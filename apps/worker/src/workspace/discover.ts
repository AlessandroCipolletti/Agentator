import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalizeExisting, displayRelative, isInsideRoot, resolveInsideRoot } from "../security/paths.js";

export type DiscoverRef = {
  rootId: string;
  relativePath: string;
  basename: string;
  contentHash: string;
  size: number;
  numericIndex: number | null;
};

export type DiscoverRequest = {
  workspaceRoot: string;
  rootId: string;
  rootRelative: string;
  glob: string;
  sort?: "natural" | "name" | "numeric";
  minItems?: number;
  maxItems?: number;
  requireContiguousIndex?: boolean;
  exclude?: string[];
  runDirectory?: string;
  masterBasename?: string;
};

const MAX_DEPTH = 8;
const MAX_FILES = 500;
export const MAX_DISCOVERY_BYTES = 262144;
const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", "coverage", ".ssh"]);
const SECRET_NAME = /(^|[._-])(secret|secrets|password|credential|credentials|token|id_rsa|api[_-]?key)([._-]|$)/i;

export function discoverFiles(request: DiscoverRequest): DiscoverRef[] {
  assertBoundedGlob(request.glob);
  if (request.glob.includes("..") || request.glob.startsWith("/") || request.glob.includes("\\") || request.glob.includes("\0")) {
    throw new Error("path_traversal");
  }
  const workspace = canonicalizeExisting(request.workspaceRoot);
  const rootRelative = request.rootRelative.replace(/^\/+|\/+$/g, "");
  if (rootRelative.includes("..") || rootRelative.includes("\\") || rootRelative.includes("\0")) {
    throw new Error("path_traversal");
  }
  const rootPath = rootRelative === "" ? workspace : resolveInsideRoot(workspace, rootRelative);
  const rootStats = statSync(rootPath);
  if (!rootStats.isDirectory()) {
    throw new Error("wrong_root");
  }
  const runDirectory = typeof request.runDirectory === "string" ? request.runDirectory.replace(/^\/+|\/+$/g, "") : "";
  if (runDirectory !== "") {
    if (runDirectory.includes("..") || runDirectory.includes("\\") || runDirectory.includes("\0") || runDirectory.startsWith("/")) {
      throw new Error("path_traversal");
    }
    resolveInsideRoot(rootPath, runDirectory);
  }
  const matcher = globToRegExp(request.glob);
  const exclude = (request.exclude ?? []).map((item) => globToRegExp(item));
  const found: DiscoverRef[] = [];
  walk(rootPath, rootPath, workspace, 0, matcher, (absolute, relativeFromRoot) => {
    if (!matcher.test(relativeFromRoot) && !matcher.test(basename(relativeFromRoot))) {
      return;
    }
    if (runDirectory !== "" && relativeFromRoot !== runDirectory && !relativeFromRoot.startsWith(`${runDirectory}/`)) {
      return;
    }
    const name = basename(relativeFromRoot);
    if (typeof request.masterBasename === "string" && request.masterBasename !== "" && name === request.masterBasename) {
      return;
    }
    if (isSecretName(name) || exclude.some((pattern) => pattern.test(relativeFromRoot) || pattern.test(name))) {
      return;
    }
    if (!supportedDiscoveryFormat(name)) {
      throw new Error("unsupported_format");
    }
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.size <= 0) {
      throw new Error("file_unreadable");
    }
    if (stats.size > MAX_DISCOVERY_BYTES) {
      throw new Error("file_too_large");
    }
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      throw new Error("file_unowned");
    }
    let body: Buffer;
    try {
      body = readFileSync(absolute);
    } catch {
      throw new Error("file_unreadable");
    }
    const workspaceRelative = displayRelative(workspace, absolute);
    found.push({
      rootId: request.rootId,
      relativePath: workspaceRelative,
      basename: name,
      contentHash: `sha256:${createHash("sha256").update(body).digest("hex")}`,
      size: stats.size,
      numericIndex: numericIndexOf(name),
    });
  });
  if (found.length > MAX_FILES) {
    throw new Error("discovery_unbounded");
  }
  const sort = request.sort ?? "natural";
  found.sort((left, right) => compareRefs(left, right, sort));
  if (sort === "natural" || sort === "numeric") {
    const seen = new Set<number>();
    for (const item of found) {
      if (item.numericIndex === null) {
        continue;
      }
      if (seen.has(item.numericIndex)) {
        throw new Error("duplicate_index");
      }
      seen.add(item.numericIndex);
    }
  }
  if (request.requireContiguousIndex === true) {
    const indexes = found.map((item) => item.numericIndex).filter((item): item is number => item !== null);
    if (indexes.length !== found.length || indexes.length === 0) {
      throw new Error("noncontiguous_index");
    }
    const start = Math.min(...indexes);
    for (let offset = 0; offset < indexes.length; offset += 1) {
      if (indexes[offset] !== start + offset) {
        throw new Error("noncontiguous_index");
      }
    }
  }
  const minItems = request.minItems ?? 0;
  const maxItems = request.maxItems;
  if (found.length < minItems) {
    throw new Error(found.length === 0 ? "empty_discovery" : "min_items");
  }
  if (typeof maxItems === "number" && found.length > maxItems) {
    throw new Error("max_items");
  }
  return found;
}

export function verifyExpectedArtifact(workspaceRoot: string, relativePath: string): { relativePath: string; contentHash: string; size: number } {
  if (relativePath.includes("..") || relativePath.startsWith("/") || relativePath.includes("\\") || relativePath.includes("\0")) {
    throw new Error("path_traversal");
  }
  const absolute = resolveInsideRoot(workspaceRoot, relativePath);
  const stats = statSync(absolute);
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_DISCOVERY_BYTES) {
    throw new Error("expected_artifact_missing");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("file_unowned");
  }
  if (!relativePath.endsWith(".plan.md") && !relativePath.endsWith(".md") && !relativePath.endsWith(".json") && !relativePath.endsWith(".txt")) {
    throw new Error("expected_artifact_format");
  }
  const body = readFileSync(absolute);
  return {
    relativePath,
    contentHash: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    size: stats.size,
  };
}

function walk(
  root: string,
  current: string,
  workspace: string,
  depth: number,
  matcher: RegExp,
  visit: (absolute: string, relativeFromRoot: string) => void,
): void {
  if (depth > MAX_DEPTH) {
    return;
  }
  let names: string[] = [];
  try {
    names = readdirSync(current);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) {
      continue;
    }
    const joined = join(current, name);
    let link;
    try {
      link = lstatSync(joined);
    } catch {
      if (matcher.test(name) || matcher.test(displayRelative(root, joined))) {
        throw new Error("file_unreadable");
      }
      continue;
    }
    let canonical: string;
    try {
      canonical = canonicalizeExisting(joined);
    } catch {
      if (matcher.test(name) || matcher.test(displayRelative(root, joined))) {
        throw new Error("file_unreadable");
      }
      continue;
    }
    if (!isInsideRoot(workspace, canonical) || !isInsideRoot(root, canonical)) {
      throw new Error("symlink_escape");
    }
    if (link.isSymbolicLink()) {
      const target = statSync(canonical);
      if (target.isDirectory()) {
        throw new Error("symlink_escape");
      }
    }
    const relativeFromRoot = displayRelative(root, canonical);
    const stats = statSync(canonical);
    if (stats.isDirectory()) {
      walk(root, canonical, workspace, depth + 1, matcher, visit);
      continue;
    }
    if (stats.isFile()) {
      visit(canonical, relativeFromRoot);
    }
  }
}

function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".pem") || lower.endsWith(".key") || SECRET_NAME.test(lower);
}

function supportedDiscoveryFormat(name: string): boolean {
  return name.endsWith(".plan.md") || name.endsWith(".md") || name.endsWith(".json") || name.endsWith(".txt");
}

function numericIndexOf(name: string): number | null {
  const match = name.match(/^(\d+)/);
  if (!match) {
    return null;
  }
  return Number.parseInt(match[1], 10);
}

function compareRefs(left: DiscoverRef, right: DiscoverRef, sort: "natural" | "name" | "numeric"): number {
  if (sort === "name") {
    return left.basename.localeCompare(right.basename) || left.relativePath.localeCompare(right.relativePath);
  }
  const leftIndex = left.numericIndex ?? Number.MAX_SAFE_INTEGER;
  const rightIndex = right.numericIndex ?? Number.MAX_SAFE_INTEGER;
  if (leftIndex !== rightIndex) {
    return leftIndex - rightIndex;
  }
  return left.basename.localeCompare(right.basename) || left.relativePath.localeCompare(right.relativePath);
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        out += ".*";
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

function assertBoundedGlob(glob: string): void {
  const trimmed = glob.trim();
  if (trimmed === "" || trimmed === "*" || trimmed === "**" || trimmed === "**/*" || trimmed === "*.*") {
    throw new Error("unbounded_glob");
  }
}
