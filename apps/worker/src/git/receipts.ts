import type { WorkerJournal } from "../journal/sqlite.js";
import {
  captureBaseline,
  committedFiles,
  currentBranch,
  currentHead,
  fileHash,
  porcelainStatus,
  remoteSha,
  type GitBaseline,
} from "./baseline.js";
import { safePush } from "./ops.js";
import { isDefaultBranch, isPrivateCommitPath } from "./policy.js";

export type GitRepoReceipt = {
  identity: string;
  workTree: string;
  baselineHead: string;
  resultingHead: string;
  branch: string;
  remote: string | null;
  outcome: "changed" | "no-op";
  success: boolean;
  pushed: boolean;
  pushSha: string | null;
  error: string | null;
  sessionId: string;
  turnId: string;
  commandId: string;
};

export type GitTurnSummary = {
  repos: GitRepoReceipt[];
  pause: boolean;
  error: string | null;
};

export function collectRepoReceipt(options: {
  baseline: GitBaseline;
  sessionId: string;
  turnId: string;
  commandId: string;
  expectCommit: boolean;
  expectPush: boolean;
  approvedRemote?: string | null;
  approvedBranch?: string | null;
  allowDefaultBranch?: boolean;
  journal?: WorkerJournal;
}): GitRepoReceipt {
  const existing = asRepoReceipt(options.journal?.getGitReceipt(options.commandId, options.baseline.identity) ?? null);
  const head = currentHead(options.baseline.workTree);
  const branch = currentBranch(options.baseline.workTree);
  if (existing && existing.resultingHead === head && existing.success) {
    return existing;
  }
  const changed = head !== "" && options.baseline.head !== "" && head !== options.baseline.head;
  const receipt: GitRepoReceipt = {
    identity: options.baseline.identity,
    workTree: options.baseline.workTree,
    baselineHead: options.baseline.head,
    resultingHead: head,
    branch,
    remote: options.baseline.remote,
    outcome: changed ? "changed" : "no-op",
    success: true,
    pushed: false,
    pushSha: null,
    error: null,
    sessionId: options.sessionId,
    turnId: options.turnId,
    commandId: options.commandId,
  };
  if (changed) {
    const files = committedFiles(options.baseline.workTree, options.baseline.head, head);
    for (const file of files) {
      if (isPrivateCommitPath(file)) {
        receipt.success = false;
        receipt.error = "private_file_staged";
        return receipt;
      }
      const dirty = options.baseline.dirty.find((item) => item.path === file);
      if (dirty && dirty.hash !== "" && dirty.hash === fileHash(options.baseline.workTree, file)) {
        receipt.success = false;
        receipt.error = "unrelated_dirty_staged";
        return receipt;
      }
    }
  }
  if (options.expectPush) {
    const remote = options.approvedRemote ?? options.baseline.remote;
    const approvedBranch = options.approvedBranch ?? branch;
    if (!remote) {
      receipt.success = false;
      receipt.error = "wrong_remote";
      return receipt;
    }
    if (branch !== approvedBranch) {
      receipt.success = false;
      receipt.error = "wrong_branch";
      return receipt;
    }
    if (!options.allowDefaultBranch && isDefaultBranch(branch, options.baseline.defaultBranch)) {
      receipt.success = false;
      receipt.error = "default_branch_protected";
      return receipt;
    }
    let pushed = remoteSha(options.baseline.workTree, remote, branch);
    if (pushed !== head.toLowerCase()) {
      try {
        const result = safePush({
          workTree: options.baseline.workTree,
          remote,
          branch,
          approvedRemote: remote,
          approvedBranch,
          allowDefaultBranch: options.allowDefaultBranch,
          defaultBranch: options.baseline.defaultBranch,
        });
        pushed = result.sha.toLowerCase();
      } catch (error) {
        receipt.success = false;
        receipt.remote = remote;
        receipt.pushSha = remoteSha(options.baseline.workTree, remote, branch);
        receipt.error = error instanceof Error ? error.message : "push_failed";
        return receipt;
      }
    }
    receipt.remote = remote;
    receipt.pushSha = pushed;
    receipt.pushed = pushed !== null && pushed === head.toLowerCase();
    if (!receipt.pushed) {
      receipt.success = false;
      receipt.error = "push_unreconciled";
    }
  }
  return receipt;
}

export function collectTurnReceipts(options: {
  baselines: GitBaseline[];
  sessionId: string;
  turnId: string;
  commandId: string;
  expectCommit: boolean;
  expectPush: boolean;
  approvedRemote?: string | null;
  approvedBranch?: string | null;
  allowDefaultBranch?: boolean;
  journal?: WorkerJournal;
}): GitTurnSummary {
  const repos = options.baselines.map((baseline) => collectRepoReceipt({ ...options, baseline }));
  for (const receipt of repos) {
    options.journal?.rememberGitReceipt(receipt);
  }
  const failed = repos.filter((item) => !item.success);
  const succeeded = repos.filter((item) => item.success && item.outcome === "changed");
  if (failed.length > 0 && succeeded.length > 0) {
    return { repos, pause: true, error: "partial_git_failure" };
  }
  if (failed.length > 0) {
    return { repos, pause: true, error: failed[0]?.error ?? "missing_receipt" };
  }
  return { repos, pause: false, error: null };
}

export function reconcileLostReceipt(options: {
  baseline: GitBaseline;
  sessionId: string;
  turnId: string;
  commandId: string;
  journal: WorkerJournal;
}): GitRepoReceipt {
  const existing = asRepoReceipt(options.journal.getGitReceipt(options.commandId, options.baseline.identity));
  if (existing) return existing;
  const receipt = collectRepoReceipt({
    baseline: options.baseline,
    sessionId: options.sessionId,
    turnId: options.turnId,
    commandId: options.commandId,
    expectCommit: false,
    expectPush: false,
    journal: options.journal,
  });
  options.journal.rememberGitReceipt(receipt);
  return receipt;
}

export function readOnlyRepoChanged(baseline: GitBaseline): boolean {
  const current = captureBaseline(baseline.workTree);
  if (!current) return true;
  return current.head !== baseline.head || JSON.stringify(current.dirty) !== JSON.stringify(baseline.dirty);
}

function asRepoReceipt(value: Record<string, unknown> | null): GitRepoReceipt | null {
  if (!value || typeof value.identity !== "string" || typeof value.commandId !== "string") return null;
  return value as unknown as GitRepoReceipt;
}

export function compactGitSummary(summary: GitTurnSummary): Record<string, unknown> {
  return {
    pause: summary.pause,
    error: summary.error,
    repos: summary.repos.map((repo) => ({
      identity: repo.identity,
      baselineHead: repo.baselineHead,
      resultingHead: repo.resultingHead,
      branch: repo.branch,
      remote: repo.remote,
      outcome: repo.outcome,
      success: repo.success,
      pushed: repo.pushed,
      pushSha: repo.pushSha,
      error: repo.error,
      sessionId: repo.sessionId,
      turnId: repo.turnId,
      commandId: repo.commandId,
    })),
  };
}

export function reconcileLostReceipts(journal: WorkerJournal): number {
  let restored = 0;
  for (const row of journal.listGitBaselines()) {
    if (journal.getGitReceipt(row.commandId, row.identity)) continue;
    const stored = row.baseline;
    const baseline = stored as GitBaseline;
    if (typeof baseline.workTree !== "string" || baseline.workTree === "") continue;
    reconcileLostReceipt({
      baseline,
      sessionId: typeof stored.sessionId === "string" ? stored.sessionId : "",
      turnId: typeof stored.turnId === "string" ? stored.turnId : "",
      commandId: row.commandId,
      journal,
    });
    restored += 1;
  }
  return restored;
}
