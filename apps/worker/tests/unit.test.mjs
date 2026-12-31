import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nextPollDelayMs, fenceIsCurrent, payloadHash } from "../dist/control-plane/poll.js";
import { executeFixtureCommand } from "../dist/execution/fixture.js";
import { WorkerJournal } from "../dist/journal/sqlite.js";
import { acquireProcessLock } from "../dist/journal/lock.js";
import { assertPrivateDataDir, resolveInsideRoot } from "../dist/security/paths.js";
import { attachmentRefsFromPayload, rootsFromPayload, validateAttachmentRefs } from "../dist/execution/attachments.js";
import { INVENTORY_MAX_DEPTH, scanWorkspace, stableFolderId } from "../dist/workspace/inventory.js";
import { revalidateScope, validateWorkspaceCommand } from "../dist/workspace/commands.js";
import { executeWorkspaceCommand } from "../dist/workspace/mutate.js";
import {
  capturePlanArtifact,
  preparePlanPreview,
  findMentionedProjectPlan,
  listProjectPlanRelativePaths,
  promptRefersToPlan,
  resolveImplicitPlanFileRef,
  resolvePlanFileName,
  resolvePlanFolder,
  snapshotPlans,
  stagePlanArtifactForGit,
  writeNativePlanContent,
} from "../dist/workspace/plans.js";
import { pinnedCatalogue, validateLocalSelection } from "../dist/provider/catalogue.js";
import { resolveScopedPath } from "../dist/workspace/scope.js";
import { parseScopeSnapshot, resolveSessionScope } from "../dist/provider/scope-guard.js";
import { workerLog } from "../dist/log.js";
import { cleanupStaleStaging, stageBytes, stagingDir } from "../dist/workspace/staging.js";
import { createHash } from "node:crypto";
import { utimesSync } from "node:fs";

function markGitRepo(dir) {
  mkdirSync(join(dir, ".git"));
}

test("poll backoff grows while idle or failing", () => {
  assert.equal(nextPollDelayMs({ baseMs: 2500, idle: false, failing: false, failures: 0, random: () => 0 }), 2500);
  assert.ok(nextPollDelayMs({ baseMs: 2500, idle: true, failing: false, failures: 0, random: () => 0 }) >= 5000);
  assert.ok(nextPollDelayMs({ baseMs: 2500, idle: false, failing: true, failures: 3, random: () => 0 }) > 2500);
  assert.equal(fenceIsCurrent(2, 2), true);
  assert.equal(fenceIsCurrent(2, 1), false);
  assert.equal(payloadHash({ message: "one" }), payloadHash({ message: "one" }));
  assert.notEqual(payloadHash({ message: "one" }), payloadHash({ message: "two" }));
});

test("inventory excludes secrets and rejects traversal and symlink escape", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "RepoA"));
  markGitRepo(join(root, "RepoA"));
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  const outside = mkdtempSync(join(tmpdir(), "agentator-out-"));
  symlinkSync(outside, join(root, "escape"));
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal);
  assert.equal(folders.some((folder) => folder.relativePath === "RepoA"), true);
  assert.equal(folders.some((folder) => folder.relativePath.includes("node_modules")), false);
  assert.equal(folders.some((folder) => folder.relativePath === "escape"), false);
  assert.equal(stableFolderId("RepoA"), stableFolderId("RepoA"));
  assert.throws(() => resolveInsideRoot(root, "../outside"));
  assert.throws(() => resolveInsideRoot(root, "escape"));
  if (root.startsWith("/var/")) {
    assert.equal(resolveInsideRoot(root.replace("/var/", "/private/var/"), "RepoA").endsWith("RepoA"), true);
  }
  journal.close();
});

test("inventory lists only the first two workspace folder levels", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "Me", "Agentator", "apps"), { recursive: true });
  markGitRepo(join(root, "Me", "Agentator"));
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal);
  assert.equal(INVENTORY_MAX_DEPTH, 2);
  assert.equal(folders.some((folder) => folder.relativePath === "Me"), false);
  assert.equal(folders.some((folder) => folder.relativePath === "Me/Agentator"), true);
  assert.equal(folders.some((folder) => folder.relativePath === "Me/Agentator/apps"), false);
  journal.rememberFolder(stableFolderId("Me/Agentator/apps"), "Me/Agentator/apps", join(root, "Me", "Agentator", "apps"));
  const again = scanWorkspace(root, journal);
  assert.equal(again.some((folder) => folder.relativePath === "Me/Agentator/apps"), false);
  journal.close();
});

test("inventory scan stops at the folder cap across sibling directories", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  for (const name of ["A", "B", "C"]) {
    const child = join(root, name, "child");
    mkdirSync(child, { recursive: true });
    markGitRepo(child);
  }
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal, 4, 3);
  assert.equal(folders.length, 3);
  journal.close();
});

test("deleted mapped folders are omitted from the scan payload", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "RepoA"));
  markGitRepo(join(root, "RepoA"));
  const journal = new WorkerJournal(data);
  const first = scanWorkspace(root, journal);
  assert.equal(first.some((folder) => folder.relativePath === "RepoA" && folder.status === "available"), true);
  rmSync(join(root, "RepoA"), { recursive: true, force: true });
  const second = scanWorkspace(root, journal);
  assert.equal(second.some((folder) => folder.relativePath === "RepoA"), false);
  journal.close();
});

test("folders moved deeper than the inventory window are omitted from the scan payload", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  const repo = join(root, "hold", "nested", "RepoA");
  mkdirSync(repo, { recursive: true });
  markGitRepo(repo);
  const journal = new WorkerJournal(data);
  journal.rememberFolder(stableFolderId("RepoA"), "RepoA", repo);
  const folders = scanWorkspace(root, journal);
  assert.equal(folders.some((folder) => folder.relativePath === "RepoA"), false);
  assert.equal(folders.some((folder) => folder.relativePath === "hold"), false);
  assert.equal(folders.some((folder) => folder.relativePath === "hold/nested"), false);
  journal.close();
});

test("inventory skips container folders and lists nested git repositories", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "Workspace", "Agentator"), { recursive: true });
  mkdirSync(join(root, "Workspace", "Payvora"), { recursive: true });
  markGitRepo(join(root, "Workspace", "Agentator"));
  markGitRepo(join(root, "Workspace", "Payvora"));
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal);
  assert.equal(folders.some((folder) => folder.relativePath === "Workspace"), false);
  assert.equal(folders.some((folder) => folder.relativePath === "Workspace/Agentator"), true);
  assert.equal(folders.some((folder) => folder.relativePath === "Workspace/Payvora"), true);
  journal.close();
});

test("agent data directory cannot sit inside the workspace root", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  assert.throws(() => assertPrivateDataDir(join(root, "private"), root), /outside the workspace root/);
  if (root.startsWith("/var/")) {
    assert.throws(
      () => assertPrivateDataDir(join(root.replace("/var/", "/private/var/"), "private"), root),
      /outside the workspace root/,
    );
  }
  assert.equal(assertPrivateDataDir(data, root).includes("agentator-data-"), true);
});

test("inventory git metadata does not run repository hooks", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-git-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  const repo = join(root, "RepoGit");
  mkdirSync(repo);
  spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: repo, stdio: "ignore" });
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  writeFileSync(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho HOOK > hook-ran\n", { mode: 0o755 });
  writeFileSync(join(repo, ".git", "hooks", "pre-auto-gc"), "#!/bin/sh\necho HOOK > hook-ran\n", { mode: 0o755 });
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal);
  const gitFolder = folders.find((folder) => folder.relativePath === "RepoGit");
  assert.equal(existsSync(join(repo, "hook-ran")), false);
  assert.equal(gitFolder?.gitRemoteAlias, "origin");
  journal.close();
});

test("fixture command writes one receipt and rejects unauthorized types", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  const journal = new WorkerJournal(data);
  const first = executeFixtureCommand({
    type: "fixture.echo",
    payload: { message: "hello" },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-1",
  });
  const second = executeFixtureCommand({
    type: "fixture.echo",
    payload: { message: "hello" },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-1",
  });
  const rejected = executeFixtureCommand({
    type: "shell.exec",
    payload: { cmd: "id" },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-2",
  });
  const invalidScope = executeFixtureCommand({
    type: "fixture.echo",
    payload: { message: "scope", folderId: "missing-folder" },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-3",
  });
  mkdirSync(join(root, "RepoA"));
  scanWorkspace(root, journal);
  const mappedId = [...journal.listMappings()].find((item) => item.relativePath === "RepoA")?.stableId;
  rmSync(join(root, "RepoA"), { recursive: true, force: true });
  const renamedScope = executeFixtureCommand({
    type: "fixture.echo",
    payload: { message: "scope", folderId: mappedId },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-5",
  });
  const badPayload = executeFixtureCommand({
    type: "fixture.echo",
    payload: { message: "x", path: "/etc/passwd" },
    workspaceRoot: root,
    agentDataDir: data,
    journal,
    commandId: "cmd-4",
  });
  assert.equal(first.status, "succeeded");
  assert.equal(second.result.replayed, true);
  assert.equal(rejected.status, "rejected");
  assert.equal(invalidScope.status, "failed");
  assert.equal(invalidScope.result.reason, "invalid_scope");
  assert.equal(renamedScope.status, "failed");
  assert.equal(renamedScope.result.reason, "invalid_scope");
  assert.equal(badPayload.status, "rejected");
  journal.close();
});

test("workspace create and clone stay confined", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "RepoA"));
  const journal = new WorkerJournal(data);
  scanWorkspace(root, journal);
  const created = validateWorkspaceCommand("workspace.create_folder", { destination: "NewApp" });
  const cloned = validateWorkspaceCommand("workspace.clone_repo", {
    destination: "Payvora",
    url: "https://github.com/example/repo.git",
  });
  assert.equal(created.destination, "NewApp");
  assert.equal(cloned.url, "https://github.com/example/repo.git");
  assert.throws(() => validateWorkspaceCommand("workspace.create_folder", { destination: "../outside" }));
  assert.throws(() => validateWorkspaceCommand("workspace.clone_repo", { destination: "Ok", url: "https://evil.example/repo.git" }));
  assert.throws(() => revalidateScope(root, journal, [{ folderId: "missing", relativePath: "Missing" }]));
  const mapped = revalidateScope(root, journal, [{ folderId: "repo", relativePath: "RepoA" }]);
  assert.equal(mapped.length, 1);
  rmSync(join(root, "RepoA"), { recursive: true, force: true });
  mkdirSync(join(root, "RepoA-moved"));
  assert.throws(() => revalidateScope(root, journal, [{ folderId: "repo", relativePath: "RepoA" }]));
  journal.close();
});

test("project scope rejects workspace fallback, read-only writes, and foreign folders", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-scope-"));
  mkdirSync(join(root, "NewApp"));
  mkdirSync(join(root, "Payvora"));
  writeFileSync(join(root, "NewApp", "readme.txt"), "ok\n");
  writeFileSync(join(root, "Payvora", "readme.txt"), "ok\n");
  const snapshot = {
    kind: "project",
    workspaceId: "workspace-id",
    primaryRootId: "newapp-id",
    roots: [
      { folderId: "newapp-id", relativePath: "NewApp", access: "read_write" },
      { folderId: "payvora-id", relativePath: "Payvora", access: "read_only" },
    ],
  };
  const writable = resolveScopedPath(root, snapshot, "newapp-id:readme.txt", true);
  assert.equal(writable.endsWith("/NewApp/readme.txt") || writable.endsWith("\\NewApp\\readme.txt"), true);
  assert.throws(() => resolveScopedPath(root, snapshot, "payvora-id:readme.txt", true), /read_only/);
  assert.equal(resolveScopedPath(root, snapshot, "payvora-id:readme.txt", false).includes("Payvora"), true);
  assert.throws(() => resolveScopedPath(root, snapshot, "workspace-id:NewApp/readme.txt", false), /outside_scope/);
  assert.throws(() => resolveScopedPath(root, snapshot, "missing-id:readme.txt", false), /outside_scope/);
  assert.throws(() => resolveScopedPath(root, snapshot, "newapp-id:../Payvora/readme.txt", false));
  rmSync(root, { recursive: true, force: true });
});

test("process interlock rejects a second worker lock", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-lock-"));
  const release = acquireProcessLock(data);
  assert.throws(() => acquireProcessLock(data), /already holds the dispatch lock/);
  release();
});

test("lost ack leaves the outbox pending until an explicit ack", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-outbox-"));
  const journal = new WorkerJournal(data);
  journal.enqueueEvent("evt-lost", { eventId: "evt-lost", status: "succeeded" });
  assert.equal(journal.pendingEvents().length, 1);
  assert.equal(journal.pendingEvents()[0]?.eventId, "evt-lost");
  journal.ackEvent("evt-lost");
  assert.equal(journal.pendingEvents().length, 0);
  journal.close();
});

test("worker runtime stays outbound and does not listen", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const runtime = readFileSync(join(root, "src/runtime.ts"), "utf8");
  const client = readFileSync(join(root, "src/control-plane/client.ts"), "utf8");
  assert.equal(/createServer|\.listen\(/.test(runtime), false);
  assert.equal(/createServer|\.listen\(/.test(client), false);
  assert.match(client, /AbortSignal\.timeout\(8000\)/);
  assert.match(runtime, /client\.control\(controlCursor\)/);
  assert.match(runtime, /adapter_unavailable/);
  assert.match(runtime, /runProductionTurn/);
  assert.match(runtime, /FIXTURE_ADAPTER|fixtureAdapter/);
  assert.match(runtime, /workflow\.prompt/);
  assert.match(runtime, /getDispatch\(options\.command\.id\)/);
  assert.match(runtime, /recoverOpenDispatches/);
  assert.match(runtime, /reconcileRequested/);
  assert.match(runtime, /forgetNativeSession/);
  assert.match(runtime, /before_dispatch/);
  assert.match(runtime, /before_ack/);
  assert.match(runtime, /after_commit/);
  assert.match(runtime, /FIXTURE_ASK/);
  assert.match(runtime, /FIXTURE_COMMIT/);
  assert.match(runtime, /beginGitGuard/);
  assert.match(runtime, /reconcileOrphanLocks\(journal\)/);
  assert.match(runtime, /runCommandUntilSettled/);
  assert.match(runtime, /control plane unavailable/);
  assert.match(runtime, /checkpoint persisted/);
});

test("fixture adapter is deterministic and test-only", async () => {
  const { runFixtureTurn, fixtureAdapterEnabled } = await import("../dist/provider/fixture.js");
  assert.equal(fixtureAdapterEnabled({}), false);
  assert.equal(fixtureAdapterEnabled({ FIXTURE_ADAPTER: "1" }), true);
  const data = mkdtempSync(join(tmpdir(), "agentator-fixture-"));
  const ok = await runFixtureTurn({
    commandId: "cmd-1",
    turnId: "turn-1",
    text: "hello",
    agentDataDir: data,
    delayMs: 30,
    cancelled: () => false,
  });
  assert.equal(ok.status, "succeeded");
  assert.equal(ok.result.text, "Fixture reply: hello");
  assert.equal(ok.result.usage?.cost, null);
  assert.equal(existsSync(join(data, "turns", "turn-1.json")), true);
  const failed = await runFixtureTurn({
    commandId: "cmd-2",
    turnId: "turn-2",
    text: "FIXTURE_FAIL",
    agentDataDir: data,
    delayMs: 30,
    cancelled: () => false,
  });
  assert.equal(failed.status, "failed");
  const uncertain = await runFixtureTurn({
    commandId: "cmd-2b",
    turnId: "turn-2b",
    text: "FIXTURE_UNCERTAIN",
    agentDataDir: data,
    delayMs: 30,
    cancelled: () => false,
  });
  assert.equal(uncertain.status, "uncertain");
  const cancelled = await runFixtureTurn({
    commandId: "cmd-3",
    turnId: "turn-3",
    text: "stop",
    agentDataDir: data,
    delayMs: 80,
    cancelled: () => true,
  });
  assert.equal(cancelled.status, "cancelled");
  rmSync(data, { recursive: true, force: true });
});

test("verified catalogue rejects unknown models, fast speed, and stale revisions", () => {
  const catalogue = pinnedCatalogue();
  assert.deepEqual(catalogue.models.map((item) => item.id), ["grok-4.7", "grok-4.6", "composer-2.5"]);
  assert.equal(catalogue.defaultModel, "grok-4.7");
  assert.equal(catalogue.providerVersion, "2.0.21");
  assert.equal(catalogue.speedExposed, true);
  assert.equal(validateLocalSelection({ model: "grok-4.6", mode: "plan" }).mode, "plan");
  assert.equal(validateLocalSelection({ model: "composer-2.5", mode: "agent", speed: "fast" }).model, "composer-2.5");
  assert.equal(validateLocalSelection({ model: "grok-4.7", mode: "agent", speed: "fast", effort: "high" }).effort, "high");
  assert.throws(() => validateLocalSelection({ model: "claude-opus-5", mode: "agent" }), /unsupported_capability/);
  assert.throws(() => validateLocalSelection({ model: "composer-2.5", mode: "agent", effort: "high" }), /unsupported_capability/);
  assert.throws(() => validateLocalSelection({ model: "grok-4.7", mode: "ask" }), /unsupported_capability/);
  assert.throws(() => validateLocalSelection({ model: "grok-4.7", catalogueRevision: 99 }), /stale_catalogue/);
  assert.throws(() => validateLocalSelection({ model: "fixture", mode: "agent" }), /unsupported_capability/);
});

test("global create and fixture clone stay confined and refresh inventory", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-mut-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  const remote = mkdtempSync(join(tmpdir(), "agentator-remote-"));
  mkdirSync(join(root, "RepoA"));
  spawnSync("git", ["init"], { cwd: remote, stdio: "ignore" });
  writeFileSync(join(remote, "README.md"), "fixture remote\n");
  spawnSync("git", ["add", "README.md"], { cwd: remote, stdio: "ignore" });
  spawnSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "-m", "init"], { cwd: remote, stdio: "ignore" });
  const journal = new WorkerJournal(data);
  const created = executeWorkspaceCommand({
    type: "workspace.create_folder",
    payload: { destination: "CreatedFolder", authorized: true, scopeKind: "global" },
    workspaceRoot: root,
    journal,
    commandId: "create-1",
  });
  assert.equal(created.status, "succeeded");
  assert.equal(existsSync(join(root, "CreatedFolder")), true);
  assert.equal(created.folders?.some((folder) => folder.relativePath === "CreatedFolder"), false);
  const cloned = executeWorkspaceCommand({
    type: "workspace.clone_repo",
    payload: {
      destination: "ClonedRepo",
      url: "https://example.invalid/fixture.git",
      authorized: true,
      scopeKind: "global",
    },
    workspaceRoot: root,
    journal,
    commandId: "clone-1",
    env: { ...process.env, FIXTURE_CLONE_REMOTE: remote },
  });
  assert.equal(cloned.status, "succeeded");
  assert.equal(existsSync(join(root, "ClonedRepo", "README.md")), true);
  assert.equal(cloned.folders?.some((folder) => folder.relativePath === "ClonedRepo"), true);
  const escaped = executeWorkspaceCommand({
    type: "workspace.create_folder",
    payload: { destination: "../outside", authorized: true },
    workspaceRoot: root,
    journal,
    commandId: "create-bad",
  });
  assert.equal(escaped.status, "rejected");
  const unauthorized = executeWorkspaceCommand({
    type: "workspace.create_folder",
    payload: { destination: "NoAuth" },
    workspaceRoot: root,
    journal,
    commandId: "create-unauth",
  });
  assert.equal(unauthorized.status, "rejected");
  const projectScoped = executeWorkspaceCommand({
    type: "workspace.clone_repo",
    payload: {
      destination: "ProjectClone",
      url: "https://github.com/example/repo.git",
      authorized: true,
      scopeKind: "project",
    },
    workspaceRoot: root,
    journal,
    commandId: "clone-project",
  });
  assert.equal(projectScoped.status, "rejected");
  journal.close();
});

test("plan artifacts are copied into a workspace-qualified path", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-"));
  const cwd = join(root, "RepoA");
  const homePlans = mkdtempSync(join(tmpdir(), "agentator-plan-home-isolated-"));
  mkdirSync(cwd);
  const previous = process.env.AGENTATOR_PLAN_HOME;
  process.env.AGENTATOR_PLAN_HOME = homePlans;
  try {
    const before = snapshotPlans(root, cwd);
    writeFileSync(join(cwd, "native.plan.md"), "# Native plan\n");
    const artifact = capturePlanArtifact({
      workspaceRoot: root,
      cwd,
      before,
      rootId: "workspace",
    });
    assert.equal(artifact.relativePath, "RepoA/native.plan.md");
    assert.equal(artifact.contentHash.length, 64);
    assert.equal(artifact.size > 0, true);
  } finally {
    if (previous === undefined) delete process.env.AGENTATOR_PLAN_HOME;
    else process.env.AGENTATOR_PLAN_HOME = previous;
  }
});

test("implicit plan refs resolve project plan mentions and session continuity", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-refs-"));
  const cwd = join(root, "RepoA");
  mkdirSync(join(cwd, "plans", "Payvora App"), { recursive: true });
  writeFileSync(join(cwd, "plans", "Payvora App", "checkout.plan.md"), "# One\n");
  writeFileSync(join(cwd, "plans", "Payvora App", "older.plan.md"), "# Old\n");
  assert.equal(promptRefersToPlan("Review the plan and add detail"), true);
  assert.equal(promptRefersToPlan("Implement login only"), false);
  assert.equal(
    findMentionedProjectPlan(root, cwd, "Payvora App", "Open checkout.plan.md and extend it"),
    "RepoA/plans/Payvora App/checkout.plan.md",
  );
  const plans = listProjectPlanRelativePaths(root, cwd, "Payvora App");
  assert.equal(plans.length, 2);
  assert.equal(
    resolveImplicitPlanFileRef({
      workspaceRoot: root,
      cwd,
      planFolder: "Payvora App",
      mode: "plan",
      promptText: "Extend the plan with API detail",
      sessionPlanRef: "RepoA/plans/Payvora App/older.plan.md",
    }),
    "RepoA/plans/Payvora App/older.plan.md",
  );
  assert.equal(
    resolveImplicitPlanFileRef({
      workspaceRoot: root,
      cwd,
      planFolder: "Payvora App",
      mode: "plan",
      promptText: "Use checkout.plan.md for the next pass",
      sessionPlanRef: "RepoA/plans/Payvora App/older.plan.md",
    }),
    "RepoA/plans/Payvora App/checkout.plan.md",
  );
});

test("plan file names prefer native plan title hints", () => {
  assert.equal(resolvePlanFileName({ planName: "Checkout flow", sessionId: "abcdef01-0000-0000-0000-000000000000" }), "Checkout-flow.plan.md");
  assert.equal(resolvePlanFileName({ title: "API redesign.plan.md", sessionId: "abcdef01-0000-0000-0000-000000000000" }), "API-redesign.plan.md");
  assert.equal(resolvePlanFileName({ sessionId: "abcdef01-0000-0000-0000-000000000000" }), "native-abcdef01.plan.md");
});

test("written project plans can be git-staged under plans/", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-git-"));
  const cwd = join(root, "RepoA");
  mkdirSync(cwd);
  spawnSync("git", ["init"], { cwd, encoding: "utf8" });
  const path = writeNativePlanContent(cwd, "# Plan body", "feature-x.plan.md", "My Project");
  assert.equal(stagePlanArtifactForGit({ workspaceRoot: root, storedPath: path }), true);
  const status = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).stdout ?? "";
  assert.match(status, /plans\/My Project\/feature-x\.plan\.md/);
  assert.match(status, /^A/m);
});

test("native plan content is written to a bounded workspace file", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-write-"));
  const cwd = join(root, "RepoA");
  mkdirSync(cwd);
  const path = writeNativePlanContent(cwd, "# Native plan body", "native-abcd1234.plan.md", "Payvora App");
  assert.equal(path.endsWith("plans/Payvora App/native-abcd1234.plan.md"), true);
  assert.equal(readFileSync(path, "utf8"), "# Native plan body\n");
  assert.equal(resolvePlanFolder({ projectName: "Payvora App" }), "Payvora App");
  assert.equal(resolvePlanFolder({ scope: { kind: "global" } }), "workspace");
  assert.throws(() => writeNativePlanContent(cwd, "   "), /plan_artifact_unreadable/);
});

test("waiting lease renew failures do not crash the worker process", () => {
  const turn = readFileSync(new URL("../src/execution/turn.ts", import.meta.url), "utf8");
  const runtime = readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8");
  assert.match(turn, /lease renew failed/);
  assert.match(runtime, /lease renew failed/);
});

test("heartbeat stays independent of claim backoff", () => {
  const runtime = readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8");
  assert.match(runtime, /heartbeatTimer = setInterval/);
  assert.match(runtime, /heartbeat failed/);
  assert.match(runtime, /clearInterval\(heartbeatTimer\)/);
});

test("startup reconcile batches completed receipts under the JSON body cap", () => {
  const runtime = readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8");
  assert.match(runtime, /function receiptBatches/);
  assert.match(runtime, /for \(const batch of receiptBatches\(receipts\)\)/);
  assert.match(runtime, /await client\.reconcile\(batch, epoch\)/);
});

test("plan preview verifies ownership, hash, and workspace scope", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-preview-"));
  const cwd = join(root, "RepoA");
  mkdirSync(cwd);
  const prepared = preparePlanPreview({
    workspaceRoot: root,
    cwd,
    rootId: "workspace",
    planContent: "# Native plan body",
    planName: "native-preview.plan.md",
    planFolder: "Payvora App",
  });
  assert.equal(prepared.artifact.relativePath, "RepoA/plans/Payvora App/native-preview.plan.md");
  assert.equal(prepared.artifact.contentHash.length, 64);
  assert.equal(prepared.preview.includes("Native plan body"), true);
  assert.equal(prepared.previewTruncated, false);
  const longPlan = `${"Plan line\n".repeat(4000)}Keep hello.txt unchanged.`;
  const truncated = preparePlanPreview({
    workspaceRoot: root,
    cwd,
    rootId: "workspace",
    planContent: longPlan,
    planName: "native-long.plan.md",
    planFolder: "Payvora App",
  });
  assert.equal(truncated.artifact.size > 24000, true);
  assert.equal(truncated.previewTruncated, true);
  assert.equal(Buffer.byteLength(truncated.preview) <= 24000, true);
  assert.equal(readFileSync(join(cwd, "plans", "Payvora App", "native-long.plan.md"), "utf8").includes("Keep hello.txt unchanged."), true);
  const outside = mkdtempSync(join(tmpdir(), "agentator-plan-out-"));
  mkdirSync(join(cwd, "plans"), { recursive: true });
  symlinkSync(outside, join(cwd, "escape-plans"));
  assert.throws(() => preparePlanPreview({
    workspaceRoot: root,
    cwd: join(cwd, "escape-plans"),
    rootId: "workspace",
    planContent: "# Escaped",
    planName: "escaped.plan.md",
  }));
});

test("plan artifacts copy a changed home plan into the workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-plan-home-"));
  const cwd = join(root, "RepoA");
  const homePlans = mkdtempSync(join(tmpdir(), "agentator-home-plans-"));
  mkdirSync(cwd);
  const previous = process.env.AGENTATOR_PLAN_HOME;
  process.env.AGENTATOR_PLAN_HOME = homePlans;
  try {
    writeFileSync(join(homePlans, "stale.plan.md"), "# Stale\n");
    const before = snapshotPlans(root, cwd);
    writeFileSync(join(homePlans, "fresh.plan.md"), "# Fresh native plan\n");
    const artifact = capturePlanArtifact({
      workspaceRoot: root,
      cwd,
      before,
      rootId: "workspace",
      planFolder: "Payvora App",
    });
    assert.equal(artifact.relativePath, "RepoA/plans/Payvora App/fresh.plan.md");
    assert.equal(existsSync(join(cwd, "plans", "Payvora App", "fresh.plan.md")), true);
    assert.equal(existsSync(join(cwd, "plans", "Payvora App", "stale.plan.md")), false);
  } finally {
    if (previous === undefined) delete process.env.AGENTATOR_PLAN_HOME;
    else process.env.AGENTATOR_PLAN_HOME = previous;
  }
});

test("duplicate dispatch journal keeps one command receipt", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-dispatch-"));
  const journal = new WorkerJournal(data);
  journal.startDispatch({
    commandId: "wf-cmd-1",
    dispatchId: "disp-1",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "started",
    receipt: null,
  });
  journal.finishDispatch("wf-cmd-1", "succeeded", JSON.stringify({ eventId: "disp-1", status: "succeeded" }));
  const stored = journal.getDispatch("wf-cmd-1");
  assert.equal(stored?.state, "succeeded");
  assert.equal(stored?.dispatchId, "disp-1");
  assert.equal(journal.getDispatch("wf-cmd-1")?.commandId, "wf-cmd-1");
  journal.close();
});

test("workflow attachment refs stay inside the workspace and match hash and size", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-attach-"));
  mkdirSync(join(root, "RepoA"));
  const file = join(root, "RepoA", "note.txt");
  writeFileSync(file, "STEP19\n");
  const hash = spawnSync("shasum", ["-a", "256", file], { encoding: "utf8" }).stdout.slice(0, 64);
  const refs = attachmentRefsFromPayload({
    attachments: [{ rootId: "repo", relativePath: "RepoA/note.txt", contentHash: hash, size: 7 }],
  });
  assert.equal(validateAttachmentRefs(root, refs), "RepoA/note.txt");
  assert.throws(() => validateAttachmentRefs(root, [{ relativePath: "../secret.txt" }]));
  assert.throws(() => validateAttachmentRefs(root, [
    { relativePath: "RepoA/note.txt" },
    { relativePath: "RepoA/note.txt" },
  ]));
  const roots = rootsFromPayload({
    scope: { roots: [{ folderId: "repo-a", relativePath: "RepoA" }] },
  });
  assert.equal(validateAttachmentRefs(root, [{ rootId: "repo-a", relativePath: "RepoA/note.txt" }], roots), "RepoA/note.txt");
  assert.throws(() => validateAttachmentRefs(root, [{ rootId: "repo-b", relativePath: "RepoA/note.txt" }], roots));
  assert.throws(() => validateAttachmentRefs(root, [{ rootId: "repo-a", relativePath: "RepoB/note.txt" }], roots));
});

test("structured worker logs redact secrets and rotate by bound", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-log-"));
  workerLog(data, "worker_start", { workerId: "fixture", secret: "should-not-appear", message: "token=abc123" });
  const line = readFileSync(join(data, "logs", "worker.log"), "utf8");
  assert.equal(line.includes("should-not-appear"), false);
  assert.equal(line.includes("abc123"), false);
  assert.match(line, /worker_start/);
  writeFileSync(join(data, "logs", "worker.log"), `${"x".repeat(1_000_001)}\n`);
  workerLog(data, "rotate", { workerId: "fixture" });
  assert.equal(existsSync(join(data, "logs", "worker.log.1")), true);
});

test("staging cleanup keeps active receipts and deletes only stale unused files", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-stage-"));
  const bytes = Buffer.from("fixture-bytes");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const active = stageBytes({
    agentDataDir: data,
    id: "11111111-1111-4111-8111-111111111111",
    bytes,
    expectedHash: hash,
    expectedSize: bytes.length,
  });
  const stale = stageBytes({
    agentDataDir: data,
    id: "22222222-2222-4222-8222-222222222222",
    bytes,
    expectedHash: hash,
    expectedSize: bytes.length,
  });
  const old = new Date(Date.now() - 90_000_000);
  utimesSync(stale.path, old, old);
  const removed = cleanupStaleStaging(data, [active.path], 86_400_000);
  assert.equal(removed, 1);
  assert.equal(existsSync(active.path), true);
  assert.equal(existsSync(stale.path), false);
  assert.equal(existsSync(stagingDir(data)), true);
});

test("project sessions do not receive the global workspace root", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-scope-root-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "RepoA"));
  markGitRepo(join(root, "RepoA"));
  mkdirSync(join(root, "GlobalOnly"));
  const journal = new WorkerJournal(data);
  const folders = scanWorkspace(root, journal);
  const repo = folders.find((folder) => folder.relativePath === "RepoA");
  assert.ok(repo);
  const snapshot = parseScopeSnapshot({
    kind: "project",
    workspaceId: "ws",
    primaryRootId: repo.stableRootId,
    roots: [{ folderId: repo.stableRootId, relativePath: "RepoA", access: "read_write" }],
  });
  const scope = resolveSessionScope(root, journal, snapshot, data);
  assert.equal(scope.cwd.endsWith("RepoA"), true);
  assert.equal(scope.cwd === root, false);
  journal.close();
});
