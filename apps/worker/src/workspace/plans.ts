import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gitExecAllowFail } from "../git/exec.js";
import { resolveGitIdentity } from "../git/identity.js";
import { assertSafeGitArgs, isPrivateCommitPath } from "../git/policy.js";
import { canonicalizeExisting, displayRelative, isInsideRoot, resolveInsideRoot } from "../security/paths.js";

export type PlanArtifactRef = {
  rootId: string;
  relativePath: string;
  contentHash: string;
  size: number;
};

export type PlanSnapshot = Map<string, { mtimeMs: number; size: number }>;

const MAX_PLAN_BYTES = 262144;

export function planHomeRoot(): string {
  const override = process.env.AGENTATOR_PLAN_HOME;
  if (typeof override === "string" && override.trim() !== "") {
    return override;
  }
  return join(homedir(), ".cursor", "plans");
}

export function planSearchRoots(workspaceRoot: string, cwd: string): string[] {
  const roots = [cwd, workspaceRoot, planHomeRoot()];
  return [...new Set(roots.filter((item) => existsSync(item)))];
}

function preferredRoots(workspaceRoot: string, cwd: string): string[] {
  return [cwd, workspaceRoot].filter((item, index, all) => existsSync(item) && all.indexOf(item) === index);
}

export function snapshotPlans(workspaceRoot: string, cwd: string): PlanSnapshot {
  const snapshot: PlanSnapshot = new Map();
  for (const root of planSearchRoots(workspaceRoot, cwd)) {
    collectPlanFiles(root, snapshot, 0);
  }
  return snapshot;
}

export const MAX_PLAN_PREVIEW = 24000;

export type PlanPreview = {
  artifact: PlanArtifactRef;
  preview: string;
  previewTruncated: boolean;
};

export function previewWorkspaceFile(options: {
  workspaceRoot: string;
  relativePath: string;
  expectedHash?: string;
}): {
  relativePath: string;
  contentHash: string;
  size: number;
  preview: string;
  previewTruncated: boolean;
} {
  const relativePath = options.relativePath.replace(/^\/+/, "");
  if (
    relativePath === ""
    || relativePath.includes("..")
    || relativePath.includes("\\")
    || relativePath.includes("\0")
    || relativePath.startsWith("/")
  ) {
    throw new Error("path_traversal");
  }
  const workspace = canonicalizeExisting(options.workspaceRoot);
  const joined = resolveInsideRoot(workspace, relativePath);
  const link = lstatSync(joined);
  if (link.isSymbolicLink()) {
    throw new Error("symlink_escape");
  }
  const stats = statSync(joined);
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_PLAN_BYTES) {
    throw new Error("plan_artifact_unreadable");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("plan_artifact_unowned");
  }
  const name = basename(relativePath);
  if (!name.endsWith(".plan.md") && !name.endsWith(".md") && !name.endsWith(".json") && !name.endsWith(".txt")) {
    throw new Error("unsupported_format");
  }
  const body = readFileSync(joined);
  const contentHash = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  const expected = typeof options.expectedHash === "string" ? options.expectedHash.replace(/^sha256:/, "") : "";
  if (expected !== "" && expected !== contentHash.slice("sha256:".length)) {
    throw new Error("attachment_mismatch");
  }
  const preview = clipUtf8(body.toString("utf8"), MAX_PLAN_PREVIEW);
  return {
    relativePath: displayRelative(workspace, joined),
    contentHash,
    size: stats.size,
    preview,
    previewTruncated: body.length > Buffer.byteLength(preview),
  };
}

export function safePlanFolder(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9._ -]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (cleaned === "" || cleaned === "." || cleaned === "..") {
    return "project";
  }
  return cleaned.slice(0, 80);
}

export function resolvePlanFolder(payload: Record<string, unknown> | null | undefined): string {
  if (payload && typeof payload.projectName === "string" && payload.projectName.trim() !== "") {
    return safePlanFolder(payload.projectName);
  }
  const scope = payload && payload.scope && typeof payload.scope === "object"
    ? payload.scope as Record<string, unknown>
    : null;
  if (scope && typeof scope.projectName === "string" && scope.projectName.trim() !== "") {
    return safePlanFolder(scope.projectName);
  }
  if (scope && scope.kind === "global") {
    return "workspace";
  }
  return "project";
}

function plansDirectory(cwd: string, folder?: string): string {
  if (typeof folder === "string" && folder.trim() !== "") {
    return join(cwd, "plans", safePlanFolder(folder));
  }
  return join(cwd, "plans");
}

/** Ensures `plans/<project>/` exists under the session cwd before Plan mode writes. */
export function ensureProjectPlansDirectory(cwd: string, folder?: string): string {
  const dir = plansDirectory(cwd, folder);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Builds `plans/<project>/<name>.plan.md` file basename from native hints.
 */
export function resolvePlanFileName(hints: {
  planName?: string | null;
  title?: string | null;
  sessionId?: string;
}): string {
  const candidates = [hints.planName, hints.title];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed === "") continue;
    const base = trimmed
      .replace(/\.plan\.md$/i, "")
      .trim()
      .replace(/[^A-Za-z0-9._ -]/g, "-")
      .replace(/\s+/g, " ")
      .replace(/^[. ]+|[. ]+$/g, "");
    if (base === "") continue;
    const slug = base.replace(/\s+/g, "-");
    return safePlanName(`${slug.slice(0, 100)}.plan.md`);
  }
  const suffix = typeof hints.sessionId === "string" && hints.sessionId.length >= 8
    ? hints.sessionId.slice(0, 8)
    : "plan";
  return safePlanName(`native-${suffix}.plan.md`);
}

export function preparePlanPreview(options: {
  workspaceRoot: string;
  cwd: string;
  rootId: string;
  planContent: string;
  planName?: string;
  planFolder?: string;
}): PlanPreview {
  const stored = writeNativePlanContent(
    options.cwd,
    options.planContent,
    options.planName ?? "native-plan.plan.md",
    options.planFolder,
  );
  const workspace = canonicalizeExisting(options.workspaceRoot);
  const canonical = canonicalizeExisting(stored);
  if (!isInsideRoot(workspace, canonical)) {
    throw new Error("plan_artifact_outside_root");
  }
  const stats = statSync(canonical);
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_PLAN_BYTES) {
    throw new Error("plan_artifact_unreadable");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("plan_artifact_unowned");
  }
  const body = readFileSync(canonical);
  const preview = clipUtf8(body.toString("utf8"), MAX_PLAN_PREVIEW);
  return {
    artifact: {
      rootId: options.rootId,
      relativePath: displayRelative(workspace, canonical),
      contentHash: createHash("sha256").update(body).digest("hex"),
      size: stats.size,
    },
    preview,
    previewTruncated: body.length > Buffer.byteLength(preview),
  };
}

function clipUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0) {
    const slice = buf.subarray(0, end);
    if (Buffer.from(slice.toString("utf8"), "utf8").equals(slice)) {
      return slice.toString("utf8");
    }
    end -= 1;
  }
  return "";
}

export function writeNativePlanContent(cwd: string, content: string, name = "native-plan.plan.md", folder?: string): string {
  const trimmed = content.trim();
  if (trimmed === "") {
    throw new Error("plan_artifact_unreadable");
  }
  const body = content.endsWith("\n") ? content : `${content}\n`;
  if (Buffer.byteLength(body) > MAX_PLAN_BYTES) {
    throw new Error("plan_artifact_unreadable");
  }
  const plansDir = plansDirectory(cwd, folder);
  mkdirSync(plansDir, { recursive: true, mode: 0o700 });
  const path = join(plansDir, safePlanName(name));
  writeFileSync(path, body, { mode: 0o600 });
  return path;
}

/** Stages a plan file so `git status` shows it ready to commit (does not commit). */
export function stagePlanArtifactForGit(options: { workspaceRoot: string; storedPath: string }): boolean {
  let canonical: string;
  try {
    canonical = canonicalizeExisting(options.storedPath);
  } catch {
    return false;
  }
  let probe = canonical;
  let identity = resolveGitIdentity(probe);
  while (!identity) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
    identity = resolveGitIdentity(probe);
  }
  if (!identity) return false;
  const repoRelative = displayRelative(identity.workTree, canonical);
  const underPlans = repoRelative.startsWith("plans/") || repoRelative.includes("/plans/");
  if (!underPlans || !repoRelative.endsWith(".plan.md")) return false;
  if (isPrivateCommitPath(repoRelative)) return false;
  try {
    assertSafeGitArgs(["add", "--", repoRelative]);
    return gitExecAllowFail(identity.workTree, ["add", "--", repoRelative]).ok;
  } catch {
    return false;
  }
}

export function capturePlanArtifact(options: {
  workspaceRoot: string;
  cwd: string;
  before: PlanSnapshot;
  rootId: string;
  planFolder?: string;
}): PlanArtifactRef {
  const after = snapshotPlans(options.workspaceRoot, options.cwd);
  const changedIn = (roots: string[]) => {
    const changed: Array<{ path: string; mtimeMs: number }> = [];
    const canonicalRoots = roots.map((root) => {
      try {
        return canonicalizeExisting(root);
      } catch {
        return root;
      }
    });
    for (const [path, meta] of after) {
      if (!canonicalRoots.some((root) => path === root || path.startsWith(`${root}/`))) continue;
      const prior = options.before.get(path);
      if (!prior || prior.mtimeMs !== meta.mtimeMs || prior.size !== meta.size) {
        changed.push({ path, mtimeMs: meta.mtimeMs });
      }
    }
    changed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return changed[0]?.path ?? null;
  };
  const source = changedIn(preferredRoots(options.workspaceRoot, options.cwd))
    ?? changedIn([planHomeRoot()]);
  if (!source) {
    throw new Error("plan_artifact_missing");
  }
  const canonicalSource = canonicalizeExisting(source);
  const stats = statSync(canonicalSource);
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_PLAN_BYTES) {
    throw new Error("plan_artifact_unreadable");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("plan_artifact_unowned");
  }
  readFileSync(canonicalSource);

  const workspace = canonicalizeExisting(options.workspaceRoot);
  let stored = canonicalSource;
  if (!isInsideRoot(workspace, canonicalSource)) {
    const plansDir = plansDirectory(options.cwd, options.planFolder);
    mkdirSync(plansDir, { recursive: true, mode: 0o700 });
    const safeName = safePlanName(basename(canonicalSource));
    stored = join(plansDir, safeName);
    copyFileSync(canonicalSource, stored);
  }
  const canonicalStored = canonicalizeExisting(stored);
  if (!isInsideRoot(workspace, canonicalStored)) {
    throw new Error("plan_artifact_outside_root");
  }
  const storedStats = statSync(canonicalStored);
  if (typeof process.getuid === "function" && storedStats.uid !== process.getuid()) {
    throw new Error("plan_artifact_unowned");
  }
  const body = readFileSync(canonicalStored);
  return {
    rootId: options.rootId,
    relativePath: displayRelative(workspace, canonicalStored),
    contentHash: createHash("sha256").update(body).digest("hex"),
    size: storedStats.size,
  };
}

export function placePlanInDirectory(options: {
  workspaceRoot: string;
  sourceRelativePath: string;
  destinationDirectory: string;
  rootId: string;
}): PlanArtifactRef & { sourceHash: string; destinationHash: string; copied: boolean } {
  const destination = options.destinationDirectory.replace(/^\/+|\/+$/g, "");
  if (destination === "" || destination.includes("..") || destination.includes("\\") || destination.includes("\0") || destination.startsWith("/")) {
    throw new Error("path_traversal");
  }
  const workspace = canonicalizeExisting(options.workspaceRoot);
  const source = resolveInsideRoot(workspace, options.sourceRelativePath);
  const sourceBody = readFileSync(source);
  const sourceHash = createHash("sha256").update(sourceBody).digest("hex");
  const sourceRelative = displayRelative(workspace, source);
  if (sourceRelative === destination || sourceRelative.startsWith(`${destination}/`)) {
    const stats = statSync(source);
    return {
      rootId: options.rootId,
      relativePath: sourceRelative,
      contentHash: sourceHash,
      size: stats.size,
      sourceHash,
      destinationHash: sourceHash,
      copied: false,
    };
  }
  const destDir = join(workspace, destination);
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const stored = join(destDir, safePlanName(basename(source)));
  copyFileSync(source, stored);
  const canonicalStored = canonicalizeExisting(stored);
  if (!isInsideRoot(workspace, canonicalStored)) {
    throw new Error("plan_artifact_outside_root");
  }
  const storedStats = statSync(canonicalStored);
  const destBody = readFileSync(canonicalStored);
  const destinationHash = createHash("sha256").update(destBody).digest("hex");
  return {
    rootId: options.rootId,
    relativePath: displayRelative(workspace, canonicalStored),
    contentHash: destinationHash,
    size: storedStats.size,
    sourceHash,
    destinationHash,
    copied: true,
  };
}

export function isProjectPlanRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === "" || normalized.includes("..") || normalized.startsWith("/")) {
    return false;
  }
  if (!normalized.toLowerCase().endsWith(".plan.md")) {
    return false;
  }
  return normalized.includes("/plans/") || normalized.startsWith("plans/");
}

const MENTIONED_PLAN_BASENAME =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?: [A-Za-z0-9][A-Za-z0-9._-]*)*\.plan\.md$/i;

function normalizeMentionedPlanBasename(fragment: string): string | null {
  const parts = fragment.trim().replace(/\s+/g, " ").split(" ");
  let chosen: string | null = null;
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = parts.slice(i).join(" ");
    if (MENTIONED_PLAN_BASENAME.test(candidate)) {
      chosen = candidate;
    }
  }
  return chosen;
}

/** Mentioned basenames from prompt text (project plans only). */
export function extractMentionedPlanFilenames(prompt: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const pattern = /([A-Za-z0-9][A-Za-z0-9._-]*(?: [A-Za-z0-9][A-Za-z0-9._-]*)*\.plan\.md)\b/gi;
  for (const match of prompt.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > 0 && /[A-Za-z0-9._-]/.test(prompt[idx - 1] ?? "")) continue;
    const raw = normalizeMentionedPlanBasename(match[1]);
    if (raw === null) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(raw);
  }
  return names;
}

export function promptRefersToPlan(prompt: string): boolean {
  const text = prompt.toLowerCase();
  if (/[a-z0-9._ -]+\.plan\.md/i.test(prompt)) return true;
  return /\b(the\s+)?plan\b/.test(text)
    || /\bprevious\s+plan\b/.test(text)
    || /\bthat\s+plan\b/.test(text)
    || /\bthis\s+plan\b/.test(text)
    || /\bil\s+plan\b/.test(text)
    || /\bquel\s+plan\b/.test(text)
    || /\bquello\s+plan\b/.test(text)
    || /\bpiano\b/.test(text)
    || /\bplan\s+precedente\b/.test(text)
    || /\bplan\s+appena\b/.test(text)
    || /\bstesso\s+plan\b/.test(text);
}

/** Newest-first workspace-relative paths under `plans/<project>/`. */
export function listProjectPlanRelativePaths(workspaceRoot: string, cwd: string, planFolder?: string): string[] {
  const dir = plansDirectory(cwd, planFolder);
  const workspace = canonicalizeExisting(workspaceRoot);
  const found: Array<{ relativePath: string; mtimeMs: number }> = [];
  collectProjectPlanFiles(dir, workspace, found, 0);
  found.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return found.map((item) => item.relativePath);
}

function collectProjectPlanFiles(
  dir: string,
  workspace: string,
  found: Array<{ relativePath: string; mtimeMs: number }>,
  depth: number,
): void {
  if (depth > 8 || !existsSync(dir)) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === ".git" || name === "node_modules") continue;
    const path = join(dir, name);
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      collectProjectPlanFiles(path, workspace, found, depth + 1);
      continue;
    }
    if (!stats.isFile() || !name.endsWith(".plan.md")) continue;
    try {
      const canonical = canonicalizeExisting(path);
      if (!isInsideRoot(workspace, canonical)) continue;
      found.push({
        relativePath: displayRelative(workspace, canonical),
        mtimeMs: stats.mtimeMs,
      });
    } catch {
      continue;
    }
  }
}

export function findMentionedProjectPlan(
  workspaceRoot: string,
  cwd: string,
  planFolder: string | undefined,
  prompt: string,
): string | null {
  const available = listProjectPlanRelativePaths(workspaceRoot, cwd, planFolder);
  if (available.length === 0) return null;
  const byBase = new Map(available.map((path) => [basename(path).toLowerCase(), path]));
  for (const mention of extractMentionedPlanFilenames(prompt)) {
    const hit = byBase.get(mention.toLowerCase());
    if (hit) return hit;
  }
  const lower = prompt.toLowerCase();
  const normalizedPaths = available
    .map((path) => path.replace(/\\/g, "/"))
    .sort((a, b) => b.length - a.length);
  for (const path of normalizedPaths) {
    if (lower.includes(path.toLowerCase())) return path;
    const plansIdx = path.toLowerCase().indexOf("/plans/");
    const fromPlans = plansIdx >= 0 ? path.slice(plansIdx + 1) : path;
    if (fromPlans !== path && lower.includes(fromPlans.toLowerCase())) return path;
  }
  return null;
}

/**
 * Resolves a project plan file for native resource_link without manual attachment.
 * Prefers explicit filenames in the prompt, then the latest session plan ref, then the newest plan on disk.
 */
export function resolveImplicitPlanFileRef(options: {
  workspaceRoot: string;
  cwd: string;
  planFolder?: string;
  mode: string;
  promptText: string;
  sessionPlanRef?: string | null;
}): string | null {
  const mentioned = findMentionedProjectPlan(
    options.workspaceRoot,
    options.cwd,
    options.planFolder,
    options.promptText,
  );
  if (mentioned) return mentioned;
  const sessionRef = typeof options.sessionPlanRef === "string"
    && options.sessionPlanRef !== ""
    && isProjectPlanRelativePath(options.sessionPlanRef)
    ? options.sessionPlanRef
    : null;
  const refers = promptRefersToPlan(options.promptText);
  if (sessionRef !== null && (options.mode === "plan" || refers)) {
    return sessionRef;
  }
  if (refers) {
    const plans = listProjectPlanRelativePaths(options.workspaceRoot, options.cwd, options.planFolder);
    return plans[0] ?? null;
  }
  return null;
}

function collectPlanFiles(root: string, snapshot: PlanSnapshot, depth: number): void {
  if (depth > 4) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(root, name);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      collectPlanFiles(path, snapshot, depth + 1);
      continue;
    }
    if (stats.isFile() && name.endsWith(".plan.md")) {
      try {
        snapshot.set(canonicalizeExisting(path), { mtimeMs: stats.mtimeMs, size: stats.size });
      } catch {
        snapshot.set(path, { mtimeMs: stats.mtimeMs, size: stats.size });
      }
    }
  }
}

function safePlanName(name: string): string {
  const trimmed = name.replace(/[^A-Za-z0-9._-]/g, "-");
  if (!trimmed.endsWith(".plan.md") || trimmed.startsWith(".")) {
    return `native-plan.plan.md`;
  }
  return trimmed.slice(0, 120);
}
