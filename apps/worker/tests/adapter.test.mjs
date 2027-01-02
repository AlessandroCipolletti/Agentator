import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WorkerJournal } from "../dist/journal/sqlite.js";
import { boundDiagnostic, classifyStopReason, collectAssistantText, extractUsage } from "../dist/provider/normalize.js";
import { parseScopeSnapshot, resolveSessionScope, writeSandboxProfile } from "../dist/provider/scope-guard.js";
import { grokAgentArgs } from "../dist/provider/acp-client.js";
import { boundInteractionSchema, isSensitivePermission, nativeInteractionResult, validateWorkerAnswer } from "../dist/provider/interaction.js";
import { permissionLaunchArgs } from "../dist/provider/scope-guard.js";
import { GrokAcpAdapter } from "../dist/provider/grok-adapter.js";
import { authorizedCredentialRef, envContainsSecrets, injectProfileCredential, resolveGrokExecutable, sanitizeAgentEnv } from "../dist/security/env.js";
import { loadWorkerConfig } from "../dist/config/index.js";
import { stableFolderId } from "../dist/workspace/inventory.js";

test("event normalization extracts final text, usage, and uncertain stops", () => {
  const text = collectAssistantText([
    { update: { sessionUpdate: "agent_thought_chunk", content: { text: "hidden" } } },
    { update: { sessionUpdate: "agent_message_chunk", content: { text: "STEP09_" } } },
    { update: { sessionUpdate: "agent_message_chunk", content: { text: "OK" } } },
  ]);
  assert.equal(text, "STEP09_OK");
  const usage = extractUsage({
    stopReason: "end_turn",
    _meta: { inputTokens: 11, outputTokens: 3, cachedReadTokens: 2, reasoningTokens: 1, totalTokens: 14 },
  });
  assert.equal(usage?.inputTokens, 11);
  assert.equal(usage?.billedAmount, null);
  assert.equal(extractUsage({ stopReason: "end_turn" }), null);
  assert.equal(classifyStopReason("end_turn"), "succeeded");
  assert.equal(classifyStopReason(null), "uncertain");
  assert.equal(classifyStopReason("end_turn", { transportLost: true }), "uncertain");
  assert.equal(classifyStopReason("cancelled"), "cancelled");
});

test("diagnostics stay bounded and redact secrets", () => {
  const diagnostic = boundDiagnostic(`token=super-secret ${"x".repeat(2000)}`, ["super-secret"]);
  assert.equal(diagnostic.includes("super-secret"), false);
  assert.match(diagnostic, /truncated/);
  assert.ok(diagnostic.length < 1600);
});

test("sanitized env injects only the cached login reference", () => {
  const clean = sanitizeAgentEnv({
    PATH: "/usr/bin",
    HOME: "/Users/owner",
    USER: "owner",
    XAI_API_KEY: "xai-secret",
    GITHUB_TOKEN: "gh-secret",
    WORKER_SECRET_REF: "file:/tmp/secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    DB_PASSWORD: "db-secret",
  });
  assert.equal(clean.HOME, "/Users/owner");
  assert.equal(clean.GROK_DISABLE_AUTOUPDATER, "1");
  assert.equal(clean.XAI_API_KEY, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.WORKER_SECRET_REF, undefined);
  assert.equal(envContainsSecrets(clean, ["xai-secret", "gh-secret", "db-secret"]), false);
  assert.equal(authorizedCredentialRef().identityRef, "cached-grok-login");
  assert.equal(injectProfileCredential(clean, "profile-secret").XAI_API_KEY, "profile-secret");
  assert.equal(injectProfileCredential(clean, "profile-secret").CURSOR_API_KEY, undefined);
  assert.equal(authorizedCredentialRef("xai-user").identityRef, "xai-user");
  assert.throws(() => authorizedCredentialRef("NOT VALID"), /unsupported_credential_ref/);
  assert.throws(() => resolveGrokExecutable({ GROK_BIN: "/tmp/not-grok", HOME: "/Users/owner" }), /untrusted_executable/);
});

test("production worker config cannot select the fake adapter", () => {
  const config = loadWorkerConfig({
    CONTROL_PLANE_URL: "http://127.0.0.1:8200",
    WORKER_ID: "worker",
    WORKER_SECRET_REF: "file:/tmp/worker.secret",
    WORKSPACE_ROOT: "/Users/owner/Workspace",
    MAX_CONCURRENT_SESSIONS: "1",
    POLL_INTERVAL_MS: "2500",
    GROK_ADAPTER: "acp-stdio",
    AGENT_DATA_DIR: "/tmp/agentator-agent-data",
  });
  assert.equal(config.fixtureAdapter, false);
  assert.equal(config.grokAdapter, "acp-stdio");
  assert.throws(() => loadWorkerConfig({
    CONTROL_PLANE_URL: "http://127.0.0.1:8200",
    WORKER_ID: "worker",
    WORKER_SECRET_REF: "file:/tmp/worker.secret",
    WORKSPACE_ROOT: "/Users/owner/Workspace",
    MAX_CONCURRENT_SESSIONS: "1",
    POLL_INTERVAL_MS: "2500",
    GROK_ADAPTER: "acp-stdio",
    AGENT_DATA_DIR: "/tmp/agentator-agent-data",
    FIXTURE_ADAPTER: "1",
  }), /FIXTURE_ADAPTER cannot override/);
  const runtime = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src/runtime.ts"), "utf8");
  assert.match(runtime, /SIGNED_OFF_ADAPTER/);
  assert.match(runtime, /runProductionTurn/);
  assert.equal(runtime.includes('FIXTURE_ADAPTER === "1"') || runtime.includes("fixtureAdapter"), true);
});

test("ACP launch pins model, disables auto-update, and applies the session sandbox", async () => {
  const args = grokAgentArgs({ model: "grok-4.7", sandbox: "agentator-test" });
  assert.deepEqual(args.slice(0, 6), ["--no-auto-update", "--no-memory", "--disable-web-search", "--model", "grok-4.7", "--permission-mode"]);
  const fastArgs = grokAgentArgs({ model: "grok-4.7", speed: "fast", effort: "high", sandbox: "agentator-test" });
  assert.equal(fastArgs.includes("grok-4.7[fast=true]"), true);
  assert.equal(fastArgs.includes("--reasoning-effort"), true);
  assert.equal(fastArgs.includes("high"), true);
  assert.equal(args.includes("default"), true);
  assert.equal(args.includes("--sandbox"), true);
  assert.equal(args.includes("agentator-test"), true);
  assert.equal(args.includes("--no-leader"), true);
  assert.equal(args.includes("--always-approve"), false);
  const policy = permissionLaunchArgs({
    snapshot: { kind: "project", workspaceId: "ws", primaryRootId: "a", roots: [] },
    cwd: "/fixtures/RepoA",
    readWrite: [],
    readOnly: ["/fixtures/ReadOnlyLib"],
    deny: ["/fixtures/Neighbor"],
    profileName: "agentator-test",
  });
  assert.equal(policy.includes("--always-approve"), false);
  assert.equal(policy.includes("Bash(rm -rf *)"), true);
  assert.equal(policy.includes("Bash(git push --force*)"), true);
  assert.equal(policy.includes("Bash(git reset*)"), true);
  assert.equal(policy.includes("Bash(git -C * reset*)"), true);
  assert.equal(policy.includes("Bash(git -C * push --force*)"), true);
  assert.equal(policy.includes("Bash(git rebase*)"), true);
  assert.equal(policy.includes("Bash(git worktree*)"), true);
  assert.equal(policy.includes("Bash(chgrp *)"), true);
  assert.equal(policy.includes("Bash(setfacl *)"), true);
  assert.equal(policy.includes("Bash(git push*)"), false);
  assert.equal(policy.includes("Edit(/fixtures/RepoA/**)"), true);
  assert.equal(policy.includes("Write(/fixtures/ReadOnlyLib/**)"), true);
  assert.equal(policy.includes("Bash"), false);
});

test("scope guard fails closed for missing roots and project workspace cwd", () => {
  const workspace = mkdtempSync(join(tmpdir(), "agentator-scope-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-scope-data-"));
  mkdirSync(join(workspace, "RepoA"));
  mkdirSync(join(workspace, "Neighbor"));
  writeFileSync(join(workspace, "RepoA", "README.md"), "a\n");
  const journal = new WorkerJournal(data);
  const folderId = stableFolderId("RepoA");
  journal.rememberFolder(folderId, "RepoA", realpathSync(join(workspace, "RepoA")));
  const snapshot = parseScopeSnapshot({
    kind: "project",
    workspaceId: "ws",
    primaryRootId: folderId,
    roots: [{ folderId, relativePath: "RepoA", access: "read_write" }],
  });
  const scope = resolveSessionScope(workspace, journal, snapshot, data);
  assert.equal(scope.cwd.endsWith("RepoA"), true);
  assert.equal(scope.deny.some((item) => item.endsWith("Neighbor")), true);
  assert.equal(scope.deny.some((item) => item === realpathSync(data)), true);
  if (existsSync(join(homedir(), ".ssh"))) {
    assert.equal(scope.deny.some((item) => item === realpathSync(join(homedir(), ".ssh"))), true);
  }
  if (existsSync(join(homedir(), "Library", "Keychains"))) {
    assert.equal(scope.deny.some((item) => item === realpathSync(join(homedir(), "Library", "Keychains"))), true);
  }
  writeSandboxProfile(scope);
  const profile = readFileSync(join(scope.cwd, ".grok", "sandbox.toml"), "utf8");
  assert.match(profile, /extends = "strict"/);
  assert.match(profile, /restrict_network = true/);
  assert.equal(scope.readWrite.includes(scope.cwd), true);
  assert.match(profile, /read_write = \[/);
  assert.equal(profile.includes(scope.cwd), true);
  assert.equal(profile.includes(realpathSync(data)), true);
  if (existsSync(join(homedir(), "Library", "Keychains"))) {
    assert.equal(profile.includes(realpathSync(join(homedir(), "Library", "Keychains"))), true);
  }
  assert.throws(
    () =>
      resolveSessionScope(
        workspace,
        journal,
        parseScopeSnapshot({
          kind: "project",
          workspaceId: "ws",
          primaryRootId: "missing",
          roots: [{ folderId: "missing", relativePath: "Gone", access: "read_write" }],
        }),
        data,
      ),
    /ENOENT|broken_scope|Path/,
  );
  journal.rememberNativeSession({
    appSessionId: "app-1",
    nativeSessionId: "native-1",
    adapterVersion: "2.0.21",
    authIdentityRef: "cached-grok-login",
  });
  assert.equal(journal.nativeSession("app-1")?.nativeSessionId, "native-1");
  assert.equal(journal.nativeSession("app-1")?.authIdentityRef, "cached-grok-login");
  journal.close();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("global scope uses the workspace root and does not deny sibling folders", () => {
  const workspace = mkdtempSync(join(tmpdir(), "agentator-global-ws-"));
  const data = mkdtempSync(join(tmpdir(), "agentator-global-data-"));
  mkdirSync(join(workspace, "RepoA"));
  mkdirSync(join(workspace, "RepoB"));
  const journal = new WorkerJournal(data);
  const repoA = stableFolderId("RepoA");
  const repoB = stableFolderId("RepoB");
  journal.rememberFolder(repoA, "RepoA", realpathSync(join(workspace, "RepoA")));
  journal.rememberFolder(repoB, "RepoB", realpathSync(join(workspace, "RepoB")));
  const scope = resolveSessionScope(
    workspace,
    journal,
    parseScopeSnapshot({
      kind: "global",
      workspaceId: "ws",
      primaryRootId: "ws",
      roots: [
        { folderId: repoA, relativePath: "RepoA", access: "read_write" },
        { folderId: repoB, relativePath: "RepoB", access: "read_write" },
      ],
    }),
    data,
  );
  assert.equal(scope.cwd, realpathSync(workspace));
  assert.equal(scope.deny.some((item) => item.endsWith("RepoA") || item.endsWith("RepoB")), false);
  assert.equal(scope.deny.some((item) => item === realpathSync(data)), true);
  if (existsSync(join(homedir(), "Library", "Keychains"))) {
    assert.equal(scope.deny.some((item) => item === realpathSync(join(homedir(), "Library", "Keychains"))), true);
  }
  const empty = resolveSessionScope(
    workspace,
    journal,
    parseScopeSnapshot({ kind: "global", workspaceId: "ws", primaryRootId: "ws", roots: [] }),
    data,
  );
  assert.equal(empty.cwd, realpathSync(workspace));
  journal.close();
  rmSync(workspace, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("inspectTurn distinguishes never started, known complete, interrupted, and uncertain", async () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-inspect-"));
  const journal = new WorkerJournal(data);
  const adapter = new GrokAcpAdapter(journal);
  const ref = {
    appSessionId: "app-inspect",
    nativeSessionId: "native-inspect",
    adapterVersion: "2.0.21",
    authIdentityRef: "cached-grok-login",
  };
  assert.equal((await adapter.inspectTurn(ref, "missing")).classification, "never_started");
  journal.rememberDispatchNative("dispatch-uncertain", "native-inspect");
  assert.equal((await adapter.inspectTurn(ref, "dispatch-uncertain")).classification, "uncertain");
  journal.startDispatch({
    commandId: "cmd-complete",
    dispatchId: "dispatch-complete",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "succeeded",
    receipt: JSON.stringify({ status: "succeeded" }),
  });
  assert.equal((await adapter.inspectTurn(ref, "dispatch-complete")).classification, "known_complete");
  journal.startDispatch({
    commandId: "cmd-interrupted",
    dispatchId: "dispatch-interrupted",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "dispatched",
    receipt: null,
  });
  journal.rememberDispatchNative("dispatch-interrupted", "native-inspect");
  assert.equal((await adapter.inspectTurn(ref, "dispatch-interrupted")).classification, "interrupted");
  journal.close();
  rmSync(data, { recursive: true, force: true });
});

test("interaction schema keeps native option ids and rejects unknown answers", () => {
  const schema = boundInteractionSchema("question", {
    questions: [{
      id: "readme_note",
      question: "Which note?",
      options: [{ id: "step11_a", label: "Append A" }, { id: "step11_b", label: "Append B" }],
    }],
  });
  assert.equal(schema.questions[0].options[0].id, "step11_a");
  validateWorkerAnswer("question", schema, {
    answers: [{ questionId: "readme_note", selectedOptionIds: ["step11_a"] }],
  });
  assert.throws(() => validateWorkerAnswer("question", schema, {
    answers: [{ questionId: "readme_note", selectedOptionIds: ["missing"] }],
  }));
  const native = nativeInteractionResult("question", "_x.ai/ask_user_question", schema, {
    answers: [{ questionId: "readme_note", selectedOptionIds: ["step11_a"] }],
  });
  assert.deepEqual(native, { outcome: "accepted", answers: { "Which note?": ["Append A"] } });
  const custom = nativeInteractionResult("question", "_x.ai/ask_user_question", {
    questions: [{
      id: "readme_note",
      question: "Which note?",
      options: [],
      allowCustom: true,
      multiSelect: false,
      required: true,
      minSelect: 1,
      maxSelect: 1,
      defaultOptionId: "",
      explanation: "",
    }],
  }, {
    answers: [{ questionId: "readme_note", selectedOptionIds: [], customText: "typed note" }],
  });
  assert.deepEqual(custom, {
    outcome: "accepted",
    answers: { "Which note?": ["typed note"] },
    annotations: { "Which note?": { notes: "typed note" } },
  });
  const permission = boundInteractionSchema("permission", {
    options: [
      { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject-once", kind: "reject_once", name: "Reject" },
    ],
    toolCall: { kind: "execute", rawInput: { command: "touch probe.txt" } },
  });
  const denied = nativeInteractionResult("permission", "session/request_permission", permission, {
    optionId: "reject-once",
    decision: "deny",
  });
  assert.deepEqual(denied, { outcome: { outcome: "selected", optionId: "reject-once" } });
  const sensitive = boundInteractionSchema("permission", {
    options: [
      { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject-once", kind: "reject_once", name: "Reject" },
    ],
    toolCall: { kind: "execute", rawInput: { command: "git push --force origin main" } },
  });
  assert.throws(() => validateWorkerAnswer("permission", sensitive, { optionId: "allow-once" }));
  validateWorkerAnswer("permission", sensitive, { optionId: "allow-once", confirmSensitive: true });
  validateWorkerAnswer("permission", sensitive, { optionId: "reject-once", decision: "deny" });
  assert.equal(isSensitivePermission({ command: "chgrp staff file.txt" }), true);
  assert.equal(isSensitivePermission({ command: "setfacl -m u:owner:rw file.txt" }), true);
  const plan = boundInteractionSchema("plan_review", {
    planContent: "# Native plan\nKeep hello.txt unchanged.",
    artifact: {
      rootId: "workspace",
      relativePath: "RepoA/plans/native.plan.md",
      contentHash: "a".repeat(64),
      size: 40,
    },
  });
  assert.equal(plan.planContent.includes("Native plan"), true);
  assert.equal(plan.artifact.relativePath, "RepoA/plans/native.plan.md");
  const spaced = boundInteractionSchema("plan_review", { planContent: "  Native plan body\n" });
  assert.equal(spaced.planContent, "  Native plan body\n");
  assert.equal(boundInteractionSchema("plan_review", {
    planContent: "Plan",
    artifact: { relativePath: "../secret.plan.md", contentHash: "a".repeat(64), size: 4 },
  }).artifact, null);
  validateWorkerAnswer("plan_review", plan, { outcome: "approved" });
  assert.throws(() => validateWorkerAnswer("plan_review", plan, { outcome: "request_changes" }));
  validateWorkerAnswer("plan_review", plan, { outcome: "request_changes", feedback: "Add rollback." });
  assert.deepEqual(nativeInteractionResult("plan_review", "_x.ai/exit_plan_mode", plan, { outcome: "approved" }), { outcome: "approved" });
  assert.deepEqual(nativeInteractionResult("plan_review", "_x.ai/exit_plan_mode", plan, {
    outcome: "request_changes",
    feedback: "Add rollback.",
  }), { outcome: "request_changes", feedback: "Add rollback." });
  assert.deepEqual(nativeInteractionResult("plan_review", "_x.ai/exit_plan_mode", plan, { outcome: "abandoned" }), { outcome: "abandoned" });
  assert.deepEqual(nativeInteractionResult("plan_review", "_x.ai/exit_plan_mode", plan, { outcome: "cancelled" }), { outcome: "abandoned" });
});

test("journal keeps pending interaction metadata and can mark it stale", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-ix-"));
  const journal = new WorkerJournal(data);
  journal.rememberInteraction({
    nativeRequestId: "0",
    kind: "permission",
    method: "session/request_permission",
    appSessionId: "app",
    nativeSessionId: "native",
    commandId: "cmd",
    epoch: 2,
    attempt: 1,
    fencingGeneration: 3,
    schema: { options: [] },
  });
  const pending = journal.pendingInteractions();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].commandId, "cmd");
  assert.equal(pending[0].epoch, 2);
  assert.equal(pending[0].fencingGeneration, 3);
  journal.markInteractionState("native", "0", "stale", "runtime_lost", "cmd");
  assert.equal(journal.pendingInteractions().length, 0);
  journal.rememberInteraction({
    nativeRequestId: "0",
    kind: "permission",
    method: "session/request_permission",
    appSessionId: "app",
    nativeSessionId: "native",
    commandId: "cmd-later",
    epoch: 2,
    attempt: 1,
    fencingGeneration: 3,
    schema: { options: [] },
  });
  const later = journal.pendingInteractions();
  assert.equal(later.length, 1);
  assert.equal(later[0].commandId, "cmd-later");
  assert.equal(later[0].nativeRequestId, "0");
  journal.close();
  rmSync(data, { recursive: true, force: true });
});

test("identity change forgets the stored native session instead of resuming it", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-identity-"));
  const journal = new WorkerJournal(data);
  journal.rememberNativeSession({
    appSessionId: "session-rotate",
    nativeSessionId: "native-old",
    adapterVersion: "2.0.21",
    authIdentityRef: "pool-a",
  });
  const stored = journal.nativeSession("session-rotate");
  assert.equal(stored?.authIdentityRef, "pool-a");
  if (stored && stored.authIdentityRef !== "pool-b") {
    journal.forgetNativeSession("session-rotate");
  }
  assert.equal(journal.nativeSession("session-rotate"), null);
  const turnSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/execution/turn.ts"), "utf8");
  const adapterSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/provider/grok-adapter.ts"), "utf8");
  assert.match(turnSource, /stored\.authIdentityRef !== identityRef/);
  assert.match(turnSource, /forgetNativeSession/);
  assert.match(adapterSource, /stored\.authIdentityRef !== this\.identityRef/);
  const runtimeSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/runtime.ts"), "utf8");
  assert.match(runtimeSource, /storedNative\?\.authIdentityRef/);
  assert.doesNotMatch(runtimeSource, /authIdentityRef: "cached-grok-login"/);
  journal.close();
  rmSync(data, { recursive: true, force: true });
});
