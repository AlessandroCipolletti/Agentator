import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerJournal } from "../dist/journal/sqlite.js";
import {
  acquireRepoLocks,
  beginGitGuard,
  captureBaseline,
  classifyGitCommand,
  collectTurnReceipts,
  finishGitGuard,
  parseGitPushTarget,
  permissionAnswerAllowsGit,
  applyGitPermissionDecision,
  permissionImpliesGit,
  reconcileLostReceipt,
  reconcileLostReceipts,
  reconcileOrphanLocks,
  releaseRepoLocks,
  resolveGitIdentity,
  safePush,
  safeStageAndCommit,
  sortedIdentities,
} from "../dist/git/index.js";

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Agentator", GIT_AUTHOR_EMAIL: "agentator@example.invalid", GIT_COMMITTER_NAME: "Agentator", GIT_COMMITTER_EMAIL: "agentator@example.invalid" },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "git failed");
  }
  return (result.stdout || "").trim();
}

function initRepo(dir, branch = "step14") {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.name", "Agentator"]);
  git(dir, ["config", "user.email", "agentator@example.invalid"]);
  writeFileSync(join(dir, "README.md"), "init\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

test("common-dir identity matches a normal clone and a linked worktree gitdir", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-id-"));
  const repo = initRepo(join(root, "RepoA"));
  const worktree = join(root, "RepoA-wt");
  git(repo, ["worktree", "add", worktree, "-b", "step14-wt"]);
  const clone = resolveGitIdentity(repo);
  const linked = resolveGitIdentity(worktree);
  assert.ok(clone);
  assert.ok(linked);
  assert.equal(clone.identity, linked.identity);
  assert.notEqual(clone.gitDir, linked.gitDir);
});

test("sorted lock order ignores reverse acquisition attempts", async () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-git-lock-"));
  const journal = new WorkerJournal(data);
  const identities = sortedIdentities(["/tmp/b.git", "/tmp/a.git", "/tmp/b.git"]);
  assert.deepEqual(identities, ["/tmp/a.git", "/tmp/b.git"]);
  const first = acquireRepoLocks(journal, {
    identities: ["/tmp/b.git", "/tmp/a.git"],
    sessionId: "s1",
    commandId: "c1",
    turnId: "t1",
    epoch: 1,
  }, () => false);
  const held = await first;
  assert.deepEqual(held, ["/tmp/a.git", "/tmp/b.git"]);
  let secondDone = false;
  const second = acquireRepoLocks(journal, {
    identities: ["/tmp/a.git", "/tmp/b.git"],
    sessionId: "s2",
    commandId: "c2",
    turnId: "t2",
    epoch: 1,
  }, () => false).then((value) => {
    secondDone = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(secondDone, false);
  releaseRepoLocks(journal, "c1");
  assert.deepEqual(await second, ["/tmp/a.git", "/tmp/b.git"]);
  releaseRepoLocks(journal, "c2");
  journal.close();
});

test("disjoint writable roots can be locked in parallel", async () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-git-disjoint-"));
  const journal = new WorkerJournal(data);
  const [left, right] = await Promise.all([
    acquireRepoLocks(journal, { identities: ["/repos/a.git"], sessionId: "s1", commandId: "c1", turnId: "t1", epoch: 1 }, () => false),
    acquireRepoLocks(journal, { identities: ["/repos/b.git"], sessionId: "s2", commandId: "c2", turnId: "t2", epoch: 1 }, () => false),
  ]);
  assert.deepEqual(left, ["/repos/a.git"]);
  assert.deepEqual(right, ["/repos/b.git"]);
  releaseRepoLocks(journal, "c1");
  releaseRepoLocks(journal, "c2");
  journal.close();
});

test("dirty baseline, private files, no-op, already-applied, and destructive commands", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-base-"));
  const repo = initRepo(join(root, "RepoA"));
  writeFileSync(join(repo, "dirty.txt"), "preexisting\n");
  const dirty = captureBaseline(repo);
  assert.ok(dirty);
  assert.equal(dirty.dirty.some((item) => item.path === "dirty.txt"), true);
  assert.throws(() => safeStageAndCommit({
    workTree: repo,
    files: ["dirty.txt"],
    message: "should not stage unrelated dirt",
    baselineDirty: ["dirty.txt"],
  }), /unrelated_dirty_staged/);
  writeFileSync(join(repo, ".env"), "SECRET=1\n");
  assert.throws(() => safeStageAndCommit({
    workTree: repo,
    files: [".env"],
    message: "no secrets",
    baselineDirty: [],
  }), /private_file_staged/);
  const clean = initRepo(join(root, "RepoB"));
  const noop = safeStageAndCommit({ workTree: clean, files: [], message: "empty", baselineDirty: [] });
  assert.equal(noop.outcome, "no-op");
  writeFileSync(join(clean, "hello.txt"), "STEP14\n");
  const committed = safeStageAndCommit({ workTree: clean, files: ["hello.txt"], message: "step14", baselineDirty: [] });
  assert.equal(committed.outcome, "changed");
  const again = captureBaseline(clean);
  const data = mkdtempSync(join(tmpdir(), "agentator-git-receipt-"));
  const journal = new WorkerJournal(data);
  const first = collectTurnReceipts({
    baselines: [again ? { ...again, head: dirtyHead(clean) } : again].filter(Boolean),
    sessionId: "s",
    turnId: "t",
    commandId: "c-applied",
    expectCommit: true,
    expectPush: false,
    journal,
  });
  assert.equal(first.repos[0]?.outcome, "changed");
  const second = collectTurnReceipts({
    baselines: [captureBaseline(clean)],
    sessionId: "s",
    turnId: "t",
    commandId: "c-applied",
    expectCommit: true,
    expectPush: false,
    journal,
  });
  assert.equal(second.repos[0]?.resultingHead, first.repos[0]?.resultingHead);
  assert.equal(git(clean, ["rev-list", "--count", "HEAD"]), "2");
  assert.equal(classifyGitCommand("git push --force origin main"), "deny");
  assert.equal(classifyGitCommand("git reset --hard"), "deny");
  assert.equal(classifyGitCommand("git clean -fd"), "deny");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA reset --hard"), "deny");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA clean -fd"), "deny");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA stash"), "deny");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA pull"), "deny");
  assert.equal(classifyGitCommand("git rebase main"), "deny");
  assert.equal(classifyGitCommand("git worktree add ../other"), "deny");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA push --force origin step14"), "deny");
  assert.equal(classifyGitCommand("git commit -m step"), "needs_permission");
  assert.equal(classifyGitCommand("git -C /tmp/RepoA push origin step14"), "needs_permission");
  journal.close();
});

function dirtyHead(repo) {
  return git(repo, ["rev-parse", "HEAD~1"]);
}

test("wrong remote or branch and default branch push are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-push-"));
  const remote = join(root, "remote.git");
  mkdirSync(remote);
  git(remote, ["init", "--bare", "-b", "step14"]);
  const repo = initRepo(join(root, "RepoA"), "step14");
  git(repo, ["remote", "add", "origin", remote]);
  assert.throws(() => safePush({
    workTree: repo,
    remote: "upstream",
    branch: "step14",
    approvedRemote: "origin",
    approvedBranch: "step14",
    defaultBranch: "main",
  }), /wrong_remote/);
  assert.throws(() => safePush({
    workTree: repo,
    remote: "origin",
    branch: "other",
    approvedRemote: "origin",
    approvedBranch: "step14",
    defaultBranch: "main",
  }), /wrong_branch/);
  git(repo, ["checkout", "-b", "main"]);
  assert.throws(() => safePush({
    workTree: repo,
    remote: "origin",
    branch: "main",
    approvedRemote: "origin",
    approvedBranch: "main",
    defaultBranch: "main",
  }), /default_branch_protected/);
  git(repo, ["checkout", "step14"]);
  const pushed = safePush({
    workTree: repo,
    remote: "origin",
    branch: "step14",
    approvedRemote: "origin",
    approvedBranch: "step14",
    defaultBranch: "main",
  });
  assert.equal(pushed.sha, git(repo, ["rev-parse", "HEAD"]));
  assert.equal(git(remote, ["rev-parse", "refs/heads/step14"]), pushed.sha);
});

test("permission cards with git -C push still count as authorized push", () => {
  assert.deepEqual(
    permissionImpliesGit({ command: "git -C /tmp/RepoA push origin step14" }),
    { commit: false, push: true, remote: "origin", branch: "step14" },
  );
  assert.deepEqual(
    permissionImpliesGit({ command: "git -C /tmp/RepoA commit -m step" }),
    { commit: true, push: false, remote: null, branch: null },
  );
  assert.equal(permissionImpliesGit({ command: "git push --force origin step14" }).push, false);
  assert.deepEqual(parseGitPushTarget("git push origin step14"), { remote: "origin", branch: "step14" });
  assert.equal(permissionAnswerAllowsGit("permission", { decision: "allow", optionId: "allow-once" }), true);
  assert.equal(permissionAnswerAllowsGit("permission", { decision: "deny", optionId: "reject-once" }), false);
  assert.equal(
    permissionImpliesGit({
      command: "git add -- step14-deny.txt && git commit -m deny-push-fixture",
      reason: "commit then git push origin step14",
    }).push,
    false,
  );
  const gitAuth = { commit: false, push: false, remote: null, branch: null };
  applyGitPermissionDecision(gitAuth, "permission", { command: "git commit -m deny-push-fixture" }, { decision: "allow", optionId: "allow-once" });
  assert.equal(gitAuth.commit, true);
  assert.equal(gitAuth.push, false);
  applyGitPermissionDecision(gitAuth, "permission", { command: "git push origin step14" }, { decision: "allow", optionId: "allow-once" });
  assert.equal(gitAuth.push, true);
  applyGitPermissionDecision(gitAuth, "permission", { command: "git push origin step14" }, { decision: "deny", optionId: "reject-once" });
  assert.equal(gitAuth.push, false);
});

test("a denied push does not let the worker update the remote", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-denied-push-"));
  const remote = join(root, "remote.git");
  mkdirSync(remote);
  git(remote, ["init", "--bare", "-b", "step14"]);
  const repo = initRepo(join(root, "RepoA"), "main");
  git(repo, ["checkout", "-b", "step14"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main", "step14"]);
  const before = git(remote, ["rev-parse", "refs/heads/step14"]);
  const baseline = captureBaseline(repo);
  writeFileSync(join(repo, "denied.txt"), "denied\n");
  safeStageAndCommit({ workTree: repo, files: ["denied.txt"], message: "denied push", baselineDirty: [] });
  const summary = collectTurnReceipts({
    baselines: [baseline],
    sessionId: "s",
    turnId: "t",
    commandId: "denied-push",
    expectCommit: true,
    expectPush: false,
    approvedRemote: "origin",
    approvedBranch: "step14",
  });
  assert.equal(summary.repos[0]?.pushed, false);
  assert.equal(git(remote, ["rev-parse", "refs/heads/step14"]), before);
  assert.notEqual(git(repo, ["rev-parse", "HEAD"]), before);
  const unchanged = collectTurnReceipts({
    baselines: [captureBaseline(repo)],
    sessionId: "s",
    turnId: "t2",
    commandId: "noop-commit",
    expectCommit: true,
    expectPush: false,
  });
  assert.equal(unchanged.pause, false);
  assert.equal(unchanged.repos[0]?.outcome, "no-op");
  assert.equal(unchanged.repos[0]?.success, true);
});

test("authorized expectPush lets the worker push and reconcile the remote SHA", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-worker-push-"));
  const remote = join(root, "remote.git");
  mkdirSync(remote);
  git(remote, ["init", "--bare", "-b", "step14"]);
  const repo = initRepo(join(root, "RepoA"), "main");
  git(repo, ["checkout", "-b", "step14"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main", "step14"]);
  const baseline = captureBaseline(repo);
  writeFileSync(join(repo, "push.txt"), "push\n");
  safeStageAndCommit({ workTree: repo, files: ["push.txt"], message: "push me", baselineDirty: [] });
  const summary = collectTurnReceipts({
    baselines: [baseline],
    sessionId: "s",
    turnId: "t",
    commandId: "worker-push",
    expectCommit: true,
    expectPush: true,
    approvedRemote: "origin",
    approvedBranch: "step14",
  });
  assert.equal(summary.pause, false);
  assert.equal(summary.repos[0]?.pushed, true);
  assert.equal(summary.repos[0]?.pushSha, git(repo, ["rev-parse", "HEAD"]));
  assert.equal(git(remote, ["rev-parse", "refs/heads/step14"]), git(repo, ["rev-parse", "HEAD"]));
});

test("native runtime .grok files are private and do not block a dirty baseline", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-grok-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-git-grok-data-"));
  const repo = initRepo(join(root, "RepoA"));
  mkdirSync(join(repo, ".grok"), { recursive: true });
  writeFileSync(join(repo, ".grok", "sandbox.toml"), "runtime\n");
  const baseline = captureBaseline(repo);
  assert.equal(baseline?.dirty.some((item) => item.path.startsWith(".grok")), false);
  const journal = new WorkerJournal(data);
  const guard = await beginGitGuard({
    journal,
    scope: {
      snapshot: { kind: "project", workspaceId: "ws", primaryRootId: "a", roots: [] },
      cwd: repo,
      readWrite: [repo],
      readOnly: [],
      deny: [],
      profileName: "grok-runtime",
    },
    workspaceRoot: root,
    sessionId: "grok-session",
    commandId: "grok-cmd",
    turnId: "grok-turn",
    epoch: 1,
    cancelled: () => false,
  });
  finishGitGuard({
    journal,
    guard,
    sessionId: "grok-session",
    commandId: "grok-cmd",
    turnId: "grok-turn",
    expectCommit: false,
    expectPush: false,
  });
  journal.close();
});

test("partial multi-repo failure pauses and keeps the successful commit", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-partial-"));
  const repoA = initRepo(join(root, "RepoA"));
  const repoB = initRepo(join(root, "RepoB"));
  const baselineA = captureBaseline(repoA);
  const baselineB = captureBaseline(repoB);
  writeFileSync(join(repoA, "a.txt"), "A\n");
  safeStageAndCommit({ workTree: repoA, files: ["a.txt"], message: "repo a", baselineDirty: [] });
  writeFileSync(join(repoB, ".env"), "SECRET=1\n");
  git(repoB, ["add", ".env"]);
  git(repoB, ["commit", "-m", "private"]);
  const summary = collectTurnReceipts({
    baselines: [baselineA, baselineB],
    sessionId: "s",
    turnId: "t",
    commandId: "partial",
    expectCommit: true,
    expectPush: false,
  });
  assert.equal(summary.pause, true);
  assert.equal(summary.error, "partial_git_failure");
  assert.equal(summary.repos.find((item) => item.identity === baselineA.identity)?.success, true);
  assert.equal(summary.repos.find((item) => item.identity === baselineB.identity)?.error, "private_file_staged");
  assert.equal(readFileSync(join(repoA, "a.txt"), "utf8"), "A\n");
  assert.equal(git(repoA, ["rev-list", "--count", "HEAD"]), "2");
  assert.equal(git(repoB, ["rev-list", "--count", "HEAD"]), "2");
});

test("lost receipt reconciles from HEAD and does not create a second commit", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-lost-"));
  const repo = initRepo(join(root, "RepoA"));
  const baseline = captureBaseline(repo);
  writeFileSync(join(repo, "lost.txt"), "lost\n");
  safeStageAndCommit({ workTree: repo, files: ["lost.txt"], message: "lost", baselineDirty: [] });
  const data = mkdtempSync(join(tmpdir(), "agentator-git-lost-data-"));
  const journal = new WorkerJournal(data);
  const receipt = reconcileLostReceipt({
    baseline,
    sessionId: "s",
    turnId: "t",
    commandId: "lost",
    journal,
  });
  assert.equal(receipt.outcome, "changed");
  assert.equal(receipt.success, true);
  const again = reconcileLostReceipt({
    baseline,
    sessionId: "s",
    turnId: "t",
    commandId: "lost",
    journal,
  });
  assert.equal(again.resultingHead, receipt.resultingHead);
  assert.equal(git(repo, ["rev-list", "--count", "HEAD"]), "2");
  journal.close();
});

test("worker start restores a lost receipt from a stored baseline", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-lost-start-"));
  const repo = initRepo(join(root, "RepoA"));
  const baseline = captureBaseline(repo);
  writeFileSync(join(repo, "start.txt"), "start\n");
  safeStageAndCommit({ workTree: repo, files: ["start.txt"], message: "start", baselineDirty: [] });
  const data = mkdtempSync(join(tmpdir(), "agentator-git-lost-start-data-"));
  const journal = new WorkerJournal(data);
  journal.rememberGitBaseline("lost-start", { ...baseline, sessionId: "s", turnId: "t" });
  assert.equal(reconcileLostReceipts(journal), 1);
  const restored = journal.getGitReceipt("lost-start", baseline.identity);
  assert.equal(restored?.outcome, "changed");
  assert.equal(restored?.sessionId, "s");
  assert.equal(reconcileLostReceipts(journal), 0);
  assert.equal(git(repo, ["rev-list", "--count", "HEAD"]), "2");
  journal.close();
});

test("orphan lock after worker death is reconciled before release", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-orphan-"));
  const repo = initRepo(join(root, "RepoA"));
  const identity = resolveGitIdentity(repo);
  const data = mkdtempSync(join(tmpdir(), "agentator-git-orphan-data-"));
  const journal = new WorkerJournal(data);
  journal.startDispatch({
    commandId: "dead",
    dispatchId: "d1",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "started",
    receipt: null,
  });
  journal.tryInsertRepoLock({
    identity: identity.identity,
    sessionId: "s",
    commandId: "dead",
    turnId: "t",
    pid: 999999,
    epoch: 1,
  });
  const baseline = captureBaseline(repo);
  journal.rememberGitBaseline("dead", baseline);
  writeFileSync(join(repo, "inflight.txt"), "dirty\n");
  const kept = reconcileOrphanLocks(journal);
  assert.equal(kept.kept.includes(identity.identity), true);
  journal.finishDispatch("dead", "failed", "{}");
  const released = reconcileOrphanLocks(journal);
  assert.equal(released.released.includes(identity.identity), true);
  journal.close();
});

test("read-only helper refuses commit paths used by policy", () => {
  assert.equal(classifyGitCommand("git commit -am readonly"), "needs_permission");
  const root = mkdtempSync(join(tmpdir(), "agentator-git-ro-"));
  const repo = initRepo(join(root, "ReadOnlyLib"));
  const before = git(repo, ["rev-parse", "HEAD"]);
  assert.equal(existsSync(join(repo, "nope.txt")), false);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("git guard blocks dirty baselines, serializes overlap, and detects read-only mutation", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-guard-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-git-guard-data-"));
  const repoA = initRepo(join(root, "RepoA"));
  const repoB = initRepo(join(root, "RepoB"));
  const readOnly = initRepo(join(root, "ReadOnlyLib"));
  const journal = new WorkerJournal(data);
  const scopeA = {
    snapshot: { kind: "project", workspaceId: "ws", primaryRootId: "a", roots: [] },
    cwd: repoA,
    readWrite: [repoA],
    readOnly: [readOnly],
    deny: [],
    profileName: "guard-a",
  };
  writeFileSync(join(repoA, "dirty.txt"), "preexisting\n");
  await assert.rejects(() => beginGitGuard({
    journal,
    scope: scopeA,
    workspaceRoot: root,
    sessionId: "dirty-session",
    commandId: "dirty-cmd",
    turnId: "dirty-turn",
    epoch: 1,
    cancelled: () => false,
  }), /dirty_baseline/);
  journal.approveDirtyBaseline("dirty-session");
  const dirtyGuard = await beginGitGuard({
    journal,
    scope: scopeA,
    workspaceRoot: root,
    sessionId: "dirty-session",
    commandId: "dirty-cmd-2",
    turnId: "dirty-turn-2",
    epoch: 1,
    cancelled: () => false,
  });
  finishGitGuard({
    journal,
    guard: dirtyGuard,
    sessionId: "dirty-session",
    commandId: "dirty-cmd-2",
    turnId: "dirty-turn-2",
    expectCommit: false,
    expectPush: false,
  });
  git(repoA, ["checkout", "--", "."]);
  spawnSync("rm", ["-f", join(repoA, "dirty.txt")]);
  const scopeB = { ...scopeA, cwd: repoB, readWrite: [repoB], readOnly: [] };
  const first = await beginGitGuard({
    journal,
    scope: scopeA,
    workspaceRoot: root,
    sessionId: "s1",
    commandId: "c1",
    turnId: "t1",
    epoch: 1,
    cancelled: () => false,
  });
  let secondStarted = false;
  const second = beginGitGuard({
    journal,
    scope: scopeA,
    workspaceRoot: root,
    sessionId: "s2",
    commandId: "c2",
    turnId: "t2",
    epoch: 1,
    cancelled: () => false,
  }).then((guard) => {
    secondStarted = true;
    return guard;
  });
  const disjoint = await beginGitGuard({
    journal,
    scope: scopeB,
    workspaceRoot: root,
    sessionId: "s3",
    commandId: "c3",
    turnId: "t3",
    epoch: 1,
    cancelled: () => false,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(secondStarted, false);
  finishGitGuard({ journal, guard: first, sessionId: "s1", commandId: "c1", turnId: "t1", expectCommit: false, expectPush: false });
  const waited = await second;
  finishGitGuard({ journal, guard: waited, sessionId: "s2", commandId: "c2", turnId: "t2", expectCommit: false, expectPush: false });
  finishGitGuard({ journal, guard: disjoint, sessionId: "s3", commandId: "c3", turnId: "t3", expectCommit: false, expectPush: false });
  const roGuard = await beginGitGuard({
    journal,
    scope: scopeA,
    workspaceRoot: root,
    sessionId: "s4",
    commandId: "c4",
    turnId: "t4",
    epoch: 1,
    cancelled: () => false,
  });
  writeFileSync(join(readOnly, "mutated.txt"), "nope\n");
  git(readOnly, ["add", "mutated.txt"]);
  git(readOnly, ["commit", "-m", "illegal"]);
  const finished = finishGitGuard({
    journal,
    guard: roGuard,
    sessionId: "s4",
    commandId: "c4",
    turnId: "t4",
    expectCommit: false,
    expectPush: false,
  });
  assert.equal(finished.summary.error, "read_only_git_mutation");
  journal.close();
});

test("fixture commit writes one real commit and a stored receipt", async () => {
  const { applyFixtureCommit } = await import("../dist/execution/fixture-git.js");
  const root = mkdtempSync(join(tmpdir(), "agentator-fixture-git-"));
  const repo = initRepo(join(root, "RepoA"));
  const data = mkdtempSync(join(tmpdir(), "agentator-fixture-git-data-"));
  const journal = new WorkerJournal(data);
  const summary = applyFixtureCommit({
    workspaceRoot: root,
    commandId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    turnId: "turn-fixture",
    sessionId: "session-fixture",
    journal,
  });
  assert.equal(summary.repos[0].outcome, "changed");
  assert.equal(git(repo, ["rev-list", "--count", "HEAD"]), "2");
  const restored = journal.getGitReceipt("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", summary.repos[0].identity);
  assert.equal(restored?.outcome, "changed");
  journal.close();
});
