export function describeGit(): string {
  return "Canonical Git common-dir locks, dirty baselines, authorized commit/push, and per-repo receipts.";
}

export { gitExec, gitExecAllowFail, pidAlive } from "./exec.js";
export { resolveGitIdentity, sameGitIdentity, type GitIdentity } from "./identity.js";
export {
  captureBaseline,
  captureIdentityBaseline,
  committedFiles,
  currentBranch,
  currentHead,
  porcelainStatus,
  remoteSha,
  type GitBaseline,
} from "./baseline.js";
export {
  classifyGitCommand,
  assertSafeGitArgs,
  isPrivateCommitPath,
  isDefaultBranch,
  approvedRemoteName,
  normalizeGitCommand,
  parseGitPushTarget,
  permissionAnswerAllowsGit,
} from "./policy.js";
export { acquireRepoLocks, releaseRepoLocks, reconcileOrphanLocks, sortedIdentities, commandHasUnackedLocalEdits } from "./locks.js";
export { discoverScopedRepos, type ScopedGitRepo } from "./discover.js";
export { safeStageAndCommit, safePush, denyDestructiveGit } from "./ops.js";
export {
  collectRepoReceipt,
  collectTurnReceipts,
  reconcileLostReceipt,
  reconcileLostReceipts,
  compactGitSummary,
  type GitRepoReceipt,
  type GitTurnSummary,
} from "./receipts.js";
export { beginGitGuard, finishGitGuard, abortGitGuard, permissionImpliesGit, applyGitPermissionDecision, type GitGuard } from "./guard.js";
