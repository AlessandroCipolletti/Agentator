import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function canonicalizeExisting(path: string): string {
  return realpathSync(path);
}

export function canonicalizeBestEffort(path: string): string {
  const resolved = resolve(path);
  const missing: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

export function isInsideRoot(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

export function assertOwnedDirectory(path: string): string {
  const canonical = canonicalizeExisting(path);
  const stats = statSync(canonical);
  if (!stats.isDirectory()) {
    throw new Error("Workspace root must be a directory");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("Workspace root must be owned by the current user");
  }
  return canonical;
}

export function resolveInsideRoot(root: string, relativePath: string): string {
  const canonicalRoot = canonicalizeExisting(root);
  if (!relativePath || relativePath.includes("\0") || relativePath.includes("\\") || isAbsolute(relativePath)) {
    throw new Error("Path is outside the workspace root");
  }
  const parts = relativePath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error("Path traversal is not allowed");
  }
  const joined = resolve(canonicalRoot, relativePath);
  const canonical = canonicalizeExisting(joined);
  if (!isInsideRoot(canonicalRoot, canonical)) {
    throw new Error("Canonical path escaped the workspace root");
  }
  const link = lstatSync(joined);
  if (link.isSymbolicLink()) {
    const target = canonicalizeExisting(joined);
    if (!isInsideRoot(root, target)) {
      throw new Error("Symlink escaped the workspace root");
    }
  }
  return canonical;
}

export function assertPrivateDataDir(agentDataDir: string, workspaceRoot: string): string {
  const canonicalRoot = canonicalizeExisting(workspaceRoot);
  const canonicalData = canonicalizeBestEffort(agentDataDir);
  if (isInsideRoot(canonicalRoot, canonicalData) || isInsideRoot(canonicalData, canonicalRoot)) {
    throw new Error("Agent data directory must stay outside the workspace root");
  }
  return canonicalData;
}

export function displayRelative(root: string, canonical: string): string {
  const value = relative(root, canonical);
  return value.split(sep).join("/");
}
