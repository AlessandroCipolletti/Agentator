import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitExec, gitExecAllowFail } from "./exec.js";
import { resolveGitIdentity, type GitIdentity } from "./identity.js";
import { isPrivateCommitPath } from "./policy.js";

export type DirtyFile = {
  path: string;
  hash: string;
};

export type GitBaseline = {
  identity: string;
  workTree: string;
  gitDir: string;
  commonDir: string;
  branch: string;
  head: string;
  defaultBranch: string | null;
  remote: string | null;
  dirty: DirtyFile[];
  statusSummary: string;
};

export function captureBaseline(path: string): GitBaseline | null {
  const identity = resolveGitIdentity(path);
  if (!identity) return null;
  return captureIdentityBaseline(identity);
}

export function captureIdentityBaseline(identity: GitIdentity): GitBaseline {
  const branch = gitExecAllowFail(identity.workTree, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "HEAD";
  const head = gitExecAllowFail(identity.workTree, ["rev-parse", "HEAD"]).stdout;
  const remote = readRemote(identity.workTree);
  const defaultBranch = readDefaultBranch(identity.workTree, remote);
  const porcelain = gitExecAllowFail(identity.workTree, ["status", "--porcelain=v1", "-uall"]).stdout;
  const dirty = parseDirty(identity.workTree, porcelain);
  return {
    identity: identity.identity,
    workTree: identity.workTree,
    gitDir: identity.gitDir,
    commonDir: identity.commonDir,
    branch,
    head,
    defaultBranch,
    remote,
    dirty,
    statusSummary: porcelain === "" ? "clean" : porcelain.split(/\r?\n/).slice(0, 40).join("\n"),
  };
}

export function fileHash(workTree: string, relativePath: string): string {
  const full = join(workTree, relativePath);
  if (!existsSync(full)) return "";
  try {
    return createHash("sha256").update(readFileSync(full)).digest("hex");
  } catch {
    return "";
  }
}

export function currentHead(workTree: string): string {
  return gitExecAllowFail(workTree, ["rev-parse", "HEAD"]).stdout;
}

export function currentBranch(workTree: string): string {
  return gitExecAllowFail(workTree, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "HEAD";
}

export function porcelainStatus(workTree: string): string {
  return gitExecAllowFail(workTree, ["status", "--porcelain=v1", "-uall"]).stdout;
}

export function committedFiles(workTree: string, fromHead: string, toHead: string): string[] {
  if (fromHead === "" || toHead === "" || fromHead === toHead) return [];
  const listed = gitExecAllowFail(workTree, ["diff", "--name-only", `${fromHead}..${toHead}`]);
  if (!listed.ok || listed.stdout === "") return [];
  return listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function remoteSha(workTree: string, remote: string, branch: string): string | null {
  const listed = gitExecAllowFail(workTree, ["ls-remote", remote, `refs/heads/${branch}`], 15000);
  if (!listed.ok || listed.stdout === "") return null;
  const sha = listed.stdout.split(/\s+/)[0] ?? "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
}

function parseDirty(workTree: string, porcelain: string): DirtyFile[] {
  if (porcelain === "") return [];
  const files: DirtyFile[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const path = line.slice(3).replace(/^.* -> /, "").trim();
    if (path === "" || isPrivateCommitPath(path)) {
      continue;
    }
    files.push({ path, hash: fileHash(workTree, path) });
  }
  return files;
}

function readRemote(workTree: string): string | null {
  const names = gitExecAllowFail(workTree, ["remote"]).stdout.split(/\r?\n/).filter(Boolean);
  if (names.includes("origin")) return "origin";
  return names[0] ?? null;
}

function readDefaultBranch(workTree: string, remote: string | null): string | null {
  if (remote) {
    const symbolic = gitExecAllowFail(workTree, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    if (symbolic.ok && symbolic.stdout.includes("/")) {
      return symbolic.stdout.split("/").pop() ?? null;
    }
  }
  for (const candidate of ["main", "master"]) {
    const exists = gitExecAllowFail(workTree, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (exists.ok) return candidate;
  }
  try {
    return gitExec(workTree, ["rev-parse", "--abbrev-ref", "HEAD"]) || null;
  } catch {
    return null;
  }
}
