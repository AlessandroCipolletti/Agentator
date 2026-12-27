import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalizeExisting, displayRelative, resolveInsideRoot } from "../security/paths.js";

const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", "coverage", ".ssh"]);
const SECRET_NAME = /(^|[._-])(secret|secrets|password|credential|credentials|token|id_rsa|api[_-]?key)([._-]|$)/i;
const ALLOWED = /\.(txt|md|pdf|png|jpe?g|gif|webp|csv|json)$/i;
const MAX_FILES = 80;
const MAX_BYTES = 2097152;

export type ListedFile = {
  rootId: string;
  relativePath: string;
  displayName: string;
  byteSize: number;
  contentHash: string;
};

export function listAttachableFiles(options: {
  workspaceRoot: string;
  roots: Array<{ folderId: string; relativePath: string }>;
}): ListedFile[] {
  const workspace = canonicalizeExisting(options.workspaceRoot);
  const found: ListedFile[] = [];
  const roots = options.roots.length > 0 ? options.roots : [{ folderId: "", relativePath: "" }];
  for (const root of roots) {
    const relative = root.relativePath.replace(/^\/+|\/+$/g, "");
    if (relative.includes("..") || relative.includes("\\") || relative.includes("\0")) {
      throw new Error("path_traversal");
    }
    const start = relative === "" ? workspace : resolveInsideRoot(workspace, relative);
    walk(start, workspace, root.folderId, found, 0);
    if (found.length >= MAX_FILES) break;
  }
  return found.slice(0, MAX_FILES);
}

function walk(dir: string, workspace: string, rootId: string, found: ListedFile[], depth: number): void {
  if (depth > 6 || found.length >= MAX_FILES) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (found.length >= MAX_FILES) return;
    if (name === "." || name === ".." || SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const absolute = join(dir, name);
    let link;
    try {
      link = lstatSync(absolute);
    } catch {
      continue;
    }
    if (link.isSymbolicLink()) continue;
    if (link.isDirectory()) {
      walk(absolute, workspace, rootId, found, depth + 1);
      continue;
    }
    if (!link.isFile() || SECRET_NAME.test(name) || (!ALLOWED.test(name) && !name.endsWith(".plan.md"))) continue;
    const stats = statSync(absolute);
    if (stats.size <= 0 || stats.size > MAX_BYTES) continue;
    const body = readFileSync(absolute);
    found.push({
      rootId,
      relativePath: displayRelative(workspace, absolute),
      displayName: basename(name),
      byteSize: stats.size,
      contentHash: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    });
  }
}
