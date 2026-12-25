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
import { scanWorkspace, stableFolderId } from "../dist/workspace/inventory.js";
import { revalidateScope, validateWorkspaceCommand } from "../dist/workspace/commands.js";
import { resolveScopedPath } from "../dist/workspace/scope.js";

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

test("missing mapped folders stay visible as unavailable broken scopes", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-data-"));
  mkdirSync(join(root, "RepoA"));
  const journal = new WorkerJournal(data);
  const first = scanWorkspace(root, journal);
  assert.equal(first.some((folder) => folder.relativePath === "RepoA" && folder.status === "available"), true);
  rmSync(join(root, "RepoA"), { recursive: true, force: true });
  const second = scanWorkspace(root, journal);
  assert.equal(second.some((folder) => folder.relativePath === "RepoA" && folder.status === "unavailable"), true);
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
  assert.match(runtime, /client\.control\(controlCursor\)/);
  assert.match(runtime, /adapter_unavailable/);
  assert.match(runtime, /runProductionTurn/);
  assert.match(runtime, /FIXTURE_ADAPTER|fixtureAdapter/);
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
