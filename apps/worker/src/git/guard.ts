import type { WorkerJournal } from "../journal/sqlite.js";
import type { ResolvedScope } from "../provider/types.js";
import { captureIdentityBaseline, type GitBaseline } from "./baseline.js";
import { discoverScopedRepos } from "./discover.js";
import { acquireRepoLocks, releaseRepoLocks } from "./locks.js";
import { collectTurnReceipts, compactGitSummary, readOnlyRepoChanged, type GitTurnSummary } from "./receipts.js";
import { normalizeGitCommand, parseGitPushTarget, permissionAnswerAllowsGit } from "./policy.js";

export type GitGuard = {
  writable: GitBaseline[];
  readOnly: GitBaseline[];
  identities: string[];
};

export async function beginGitGuard(options: {
  journal: WorkerJournal;
  scope: ResolvedScope;
  workspaceRoot: string;
  sessionId: string;
  commandId: string;
  turnId: string;
  epoch: number;
  cancelled: () => boolean;
  markWaiting?: (waiting: boolean) => void;
}): Promise<GitGuard> {
  const repos = discoverScopedRepos(options.scope, options.workspaceRoot);
  const writable = repos.filter((repo) => repo.access === "read_write");
  const readOnly = repos.filter((repo) => repo.access === "read_only");
  const identities = await acquireRepoLocks(
    options.journal,
    {
      identities: writable.map((repo) => repo.identity),
      sessionId: options.sessionId,
      commandId: options.commandId,
      turnId: options.turnId,
      epoch: options.epoch,
    },
    options.cancelled,
    options.markWaiting,
  );
  const writableBaselines = writable.map((repo) => captureIdentityBaseline(repo));
  const readOnlyBaselines = readOnly.map((repo) => captureIdentityBaseline(repo));
  for (const baseline of writableBaselines) {
    options.journal.rememberGitBaseline(options.commandId, {
      ...baseline,
      sessionId: options.sessionId,
      turnId: options.turnId,
    });
  }
  const dirty = writableBaselines.filter((baseline) => baseline.dirty.length > 0);
  if (dirty.length > 0 && !options.journal.dirtyBaselineApproved(options.sessionId)) {
    releaseRepoLocks(options.journal, options.commandId);
    throw new Error("dirty_baseline");
  }
  return { writable: writableBaselines, readOnly: readOnlyBaselines, identities };
}

export function finishGitGuard(options: {
  journal: WorkerJournal;
  guard: GitGuard;
  sessionId: string;
  commandId: string;
  turnId: string;
  expectCommit: boolean;
  expectPush: boolean;
  approvedRemote?: string | null;
  approvedBranch?: string | null;
}): { summary: GitTurnSummary; compact: Record<string, unknown> } {
  for (const baseline of options.guard.readOnly) {
    if (readOnlyRepoChanged(baseline)) {
      releaseRepoLocks(options.journal, options.commandId);
      const summary: GitTurnSummary = {
        repos: [],
        pause: true,
        error: "read_only_git_mutation",
      };
      return { summary, compact: compactGitSummary(summary) };
    }
  }
  const summary = collectTurnReceipts({
    baselines: options.guard.writable,
    sessionId: options.sessionId,
    turnId: options.turnId,
    commandId: options.commandId,
    expectCommit: options.expectCommit,
    expectPush: options.expectPush,
    approvedRemote: options.approvedRemote,
    approvedBranch: options.approvedBranch,
    journal: options.journal,
  });
  releaseRepoLocks(options.journal, options.commandId);
  return { summary, compact: compactGitSummary(summary) };
}

export function abortGitGuard(journal: WorkerJournal, commandId: string): void {
  releaseRepoLocks(journal, commandId);
}

export function permissionImpliesGit(schema: Record<string, unknown>): {
  commit: boolean;
  push: boolean;
  remote: string | null;
  branch: string | null;
} {
  const command = String(schema.command ?? schema.action ?? "").trim();
  const haystack = normalizeGitCommand(command).toLowerCase();
  const gitPush = /\bgit\s+push\b/.test(haystack);
  const target = parseGitPushTarget(command);
  return {
    commit: /\bgit\s+commit\b/.test(haystack),
    push: gitPush && !/--force|\s-f(\s|$)|force-with-lease/.test(haystack),
    remote: target.remote,
    branch: target.branch,
  };
}

export function applyGitPermissionDecision(
  gitAuth: { commit: boolean; push: boolean; remote: string | null; branch: string | null },
  kind: string,
  schema: Record<string, unknown>,
  answer: Record<string, unknown>,
): void {
  if (kind !== "permission") return;
  const gitNeed = permissionImpliesGit(schema);
  if (permissionAnswerAllowsGit(kind, answer)) {
    gitAuth.commit = gitAuth.commit || gitNeed.commit;
    gitAuth.push = gitAuth.push || gitNeed.push;
    if (gitNeed.remote) gitAuth.remote = gitNeed.remote;
    if (gitNeed.branch) gitAuth.branch = gitNeed.branch;
    return;
  }
  if (gitNeed.push) gitAuth.push = false;
}
