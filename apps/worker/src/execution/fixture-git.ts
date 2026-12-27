import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureBaseline,
  collectTurnReceipts,
  compactGitSummary,
  resolveGitIdentity,
  safeStageAndCommit,
} from "../git/index.js";
import type { WorkerJournal } from "../journal/sqlite.js";

export function applyFixtureCommit(options: {
  workspaceRoot: string;
  commandId: string;
  turnId: string;
  sessionId: string;
  journal: WorkerJournal;
}): Record<string, unknown> {
  const repo = findFixtureRepo(options.workspaceRoot);
  if (!repo) {
    throw new Error("fixture_git_missing");
  }
  const baseline = captureBaseline(repo);
  if (!baseline) {
    throw new Error("fixture_git_missing");
  }
  options.journal.rememberGitBaseline(options.commandId, {
    ...baseline,
    sessionId: options.sessionId,
    turnId: options.turnId,
  });
  const file = `fixture-commit-${options.commandId.slice(0, 8)}.txt`;
  writeFileSync(join(repo, file), `fixture commit ${options.commandId}\n`);
  safeStageAndCommit({
    workTree: repo,
    files: [file],
    message: `fixture ${options.commandId.slice(0, 8)}`,
    baselineDirty: baseline.dirty.map((item) => item.path),
  });
  return compactGitSummary(collectTurnReceipts({
    baselines: [baseline],
    sessionId: options.sessionId,
    turnId: options.turnId,
    commandId: options.commandId,
    expectCommit: true,
    expectPush: false,
    journal: options.journal,
  }));
}

function findFixtureRepo(workspaceRoot: string): string | null {
  const preferred = join(workspaceRoot, "RepoA");
  if (resolveGitIdentity(preferred)) return preferred;
  for (const name of readdirSync(workspaceRoot)) {
    const path = join(workspaceRoot, name);
    if (resolveGitIdentity(path)) return path;
  }
  return resolveGitIdentity(workspaceRoot) ? workspaceRoot : null;
}
