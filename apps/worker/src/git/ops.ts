import { gitExec, gitExecAllowFail } from "./exec.js";
import { currentBranch, currentHead, remoteSha } from "./baseline.js";
import { approvedRemoteName, assertSafeGitArgs, isDefaultBranch, isPrivateCommitPath } from "./policy.js";

export function safeStageAndCommit(options: {
  workTree: string;
  files: string[];
  message: string;
  baselineDirty: string[];
}): { head: string; outcome: "changed" | "no-op" } {
  const intended = options.files.map((file) => file.trim()).filter(Boolean);
  if (intended.length === 0) {
    return { head: currentHead(options.workTree), outcome: "no-op" };
  }
  for (const file of intended) {
    if (isPrivateCommitPath(file)) throw new Error("private_file_staged");
    if (options.baselineDirty.includes(file)) throw new Error("unrelated_dirty_staged");
  }
  assertSafeGitArgs(["add", "--", ...intended]);
  gitExec(options.workTree, ["add", "--", ...intended]);
  const staged = gitExecAllowFail(options.workTree, ["diff", "--cached", "--name-only"]).stdout;
  if (staged === "") {
    return { head: currentHead(options.workTree), outcome: "no-op" };
  }
  for (const file of staged.split(/\r?\n/).filter(Boolean)) {
    if (isPrivateCommitPath(file) || options.baselineDirty.includes(file)) {
      gitExecAllowFail(options.workTree, ["restore", "--staged", "--", file]);
      throw new Error(isPrivateCommitPath(file) ? "private_file_staged" : "unrelated_dirty_staged");
    }
  }
  gitExec(options.workTree, ["commit", "-m", options.message]);
  return { head: currentHead(options.workTree), outcome: "changed" };
}

export function safePush(options: {
  workTree: string;
  remote?: string | null;
  branch?: string | null;
  approvedRemote?: string | null;
  approvedBranch?: string | null;
  allowDefaultBranch?: boolean;
  defaultBranch?: string | null;
}): { remote: string; branch: string; sha: string } {
  const remote = approvedRemoteName(options.remote);
  const branch = (options.branch ?? currentBranch(options.workTree)).trim();
  const approvedRemote = approvedRemoteName(options.approvedRemote ?? remote);
  const approvedBranch = (options.approvedBranch ?? branch).trim();
  if (remote !== approvedRemote) throw new Error("wrong_remote");
  if (branch !== approvedBranch) throw new Error("wrong_branch");
  if (!options.allowDefaultBranch && isDefaultBranch(branch, options.defaultBranch ?? null)) {
    throw new Error("default_branch_protected");
  }
  assertSafeGitArgs(["push", remote, `refs/heads/${branch}:refs/heads/${branch}`]);
  const pushed = gitExecAllowFail(options.workTree, ["push", remote, `refs/heads/${branch}:refs/heads/${branch}`], 20000);
  const local = currentHead(options.workTree);
  const remoteHead = remoteSha(options.workTree, remote, branch);
  if (remoteHead && remoteHead === local.toLowerCase()) {
    return { remote, branch, sha: local };
  }
  if (!pushed.ok) {
    throw new Error("push_failed");
  }
  if (!remoteHead || remoteHead !== local.toLowerCase()) {
    throw new Error("push_unreconciled");
  }
  return { remote, branch, sha: local };
}

export function denyDestructiveGit(args: string[]): never | void {
  assertSafeGitArgs(args);
  throw new Error("destructive_git_denied");
}
