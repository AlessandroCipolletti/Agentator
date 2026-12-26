import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ResolvedScope } from "../provider/types.js";
import { resolveGitIdentity, type GitIdentity } from "./identity.js";

export type ScopedGitRepo = GitIdentity & {
  access: "read_write" | "read_only";
};

export function discoverScopedRepos(scope: ResolvedScope, workspaceRoot: string): ScopedGitRepo[] {
  const found = new Map<string, ScopedGitRepo>();
  const writable = scope.snapshot.kind === "global" ? [workspaceRoot, ...scope.readWrite] : scope.readWrite;
  for (const root of writable) {
    addRepo(found, root, "read_write");
    if (scope.snapshot.kind === "global" || root === workspaceRoot) {
      for (const nested of nestedGitRoots(root)) {
        addRepo(found, nested, "read_write");
      }
    }
  }
  for (const root of scope.readOnly) {
    addRepo(found, root, found.get(resolveGitIdentity(root)?.identity ?? "")?.access === "read_write" ? "read_write" : "read_only");
  }
  return [...found.values()].sort((left, right) => left.identity.localeCompare(right.identity));
}

function addRepo(found: Map<string, ScopedGitRepo>, path: string, access: "read_write" | "read_only"): void {
  const identity = resolveGitIdentity(path);
  if (!identity) return;
  const existing = found.get(identity.identity);
  if (existing && existing.access === "read_write") return;
  found.set(identity.identity, { ...identity, access });
}

function nestedGitRoots(root: string, depth = 0): string[] {
  if (depth > 3 || !existsSync(root)) return [];
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const nested: string[] = [];
  for (const name of entries) {
    if (!name || name.startsWith(".") || name === "node_modules" || name === "vendor") continue;
    const candidate = join(root, name);
    try {
      if (!lstatSync(candidate).isDirectory()) continue;
    } catch {
      continue;
    }
    if (existsSync(join(candidate, ".git"))) nested.push(candidate);
    nested.push(...nestedGitRoots(candidate, depth + 1));
  }
  return nested;
}
