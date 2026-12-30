import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { displayRelative, isInsideRoot } from "../security/paths.js";
import type { WorkerJournal } from "../journal/sqlite.js";

const EXCLUDED = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  ".next",
  ".cache",
  ".turbo",
  ".env",
  ".ssh",
]);

export type InventoryFolder = {
  stableRootId: string;
  relativePath: string;
  gitBranch: string | null;
  gitRemoteAlias: string | null;
  status: "available" | "unavailable";
};

export const MAX_INVENTORY_FOLDERS = 5000;
export const INVENTORY_MAX_DEPTH = 2;

export function stableFolderId(relativePath: string): string {
  return createHash("sha256").update(relativePath).digest("hex").slice(0, 32);
}

export function relativeFolderDepth(relativePath: string): number {
  return relativePath.split("/").filter(Boolean).length;
}

export function scanWorkspace(root: string, journal: WorkerJournal, maxDepth = INVENTORY_MAX_DEPTH, maxFolders = MAX_INVENTORY_FOLDERS): InventoryFolder[] {
  const canonicalRoot = realpathSync(root);
  const folders: InventoryFolder[] = [];
  walk(canonicalRoot, canonicalRoot, 0, maxDepth, folders, journal, maxFolders);
  const seen = new Set(folders.map((folder) => folder.stableRootId));
  for (const mapped of journal.listMappings()) {
    if (seen.has(mapped.stableId) || folders.length >= maxFolders) continue;
    if (relativeFolderDepth(mapped.relativePath) > maxDepth) continue;
    if (!existsSync(mapped.canonicalPath)) {
      continue;
    }
    let canonical: string;
    try {
      canonical = realpathSync(mapped.canonicalPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(canonicalRoot, canonical)) continue;
    const currentRelative = displayRelative(canonicalRoot, canonical);
    if (!currentRelative || currentRelative.startsWith("..") || relativeFolderDepth(currentRelative) > maxDepth) {
      continue;
    }
    if (!isGitRepository(canonical)) {
      continue;
    }
    const git = readGitMetadata(canonical);
    folders.push({
      stableRootId: mapped.stableId,
      relativePath: mapped.relativePath,
      gitBranch: git.branch,
      gitRemoteAlias: git.remote,
      status: "unavailable",
    });
  }
  return folders;
}

function walk(
  root: string,
  current: string,
  depth: number,
  maxDepth: number,
  folders: InventoryFolder[],
  journal: WorkerJournal,
  maxFolders: number,
): void {
  if (depth >= maxDepth || folders.length >= maxFolders) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(current);
  } catch {
    return;
  }
  for (const name of entries) {
    if (folders.length >= maxFolders) return;
    if (EXCLUDED.has(name) || name.startsWith(".")) continue;
    const joined = join(current, name);
    let stats;
    try {
      stats = lstatSync(joined);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) {
      try {
        const target = realpathSync(joined);
        if (!isInsideRoot(root, target)) continue;
      } catch {
        continue;
      }
    }
    if (!stats.isDirectory() && !stats.isSymbolicLink()) continue;
    let canonical: string;
    try {
      canonical = realpathSync(joined);
    } catch {
      continue;
    }
    if (!isInsideRoot(root, canonical)) continue;
    const relativePath = displayRelative(root, canonical);
    if (!relativePath || relativePath.startsWith("..")) continue;
    const stableRootId = stableFolderId(relativePath);
    journal.rememberFolder(stableRootId, relativePath, canonical);
    if (isGitRepository(canonical)) {
      const git = readGitMetadata(canonical);
      folders.push({
        stableRootId,
        relativePath,
        gitBranch: git.branch,
        gitRemoteAlias: git.remote,
        status: "available",
      });
      if (folders.length >= maxFolders) return;
    }
    walk(root, canonical, depth + 1, maxDepth, folders, journal, maxFolders);
    if (folders.length >= maxFolders) return;
  }
}

function gitRead(path: string, args: string[]): string {
  return execFileSync("git", ["-C", path, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  }).trim();
}

function isGitRepository(path: string): boolean {
  return existsSync(join(path, ".git"));
}

function readGitMetadata(path: string): { branch: string | null; remote: string | null } {
  if (!isGitRepository(path)) {
    return { branch: null, remote: null };
  }
  let branch: string | null = null;
  try {
    branch = gitRead(path, ["rev-parse", "--abbrev-ref", "HEAD"]) || null;
  } catch {
    branch = null;
  }
  let remote: string | null = null;
  try {
    const names = gitRead(path, ["remote"]).split(/\r?\n/).filter(Boolean);
    remote = names.includes("origin") ? "origin" : (names[0] ?? null);
  } catch {
    remote = null;
  }
  return { branch, remote };
}
