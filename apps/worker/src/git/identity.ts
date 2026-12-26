import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { gitExecAllowFail } from "./exec.js";

export type GitIdentity = {
  workTree: string;
  gitDir: string;
  commonDir: string;
  identity: string;
};

export function resolveGitIdentity(path: string): GitIdentity | null {
  if (!existsSync(path)) return null;
  const parsed = gitExecAllowFail(path, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  if (!parsed.ok) return null;
  const lines = parsed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== "true" || lines.length < 4) return null;
  const workTree = canonicalize(lines[1] ?? path);
  const gitDir = canonicalize(absolutize(workTree, lines[2] ?? ""));
  const commonDir = canonicalize(absolutize(workTree, lines[3] ?? ""));
  if (workTree === "" || gitDir === "" || commonDir === "") return null;
  return { workTree, gitDir, commonDir, identity: commonDir };
}

export function sameGitIdentity(left: string, right: string): boolean {
  const a = resolveGitIdentity(left);
  const b = resolveGitIdentity(right);
  return a !== null && b !== null && a.identity === b.identity;
}

function absolutize(workTree: string, value: string): string {
  if (value === "") return "";
  return isAbsolute(value) ? value : resolve(workTree, value);
}

function canonicalize(path: string): string {
  if (path === "") return "";
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
