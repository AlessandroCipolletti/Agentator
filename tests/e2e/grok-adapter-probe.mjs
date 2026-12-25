import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WorkerJournal } from "../../apps/worker/dist/journal/sqlite.js";
import { GrokAcpAdapter } from "../../apps/worker/dist/provider/grok-adapter.js";
import { parseScopeSnapshot, resolveSessionScope } from "../../apps/worker/dist/provider/scope-guard.js";
import { outcomeFromEvents } from "../../apps/worker/dist/provider/normalize.js";
import { stableFolderId } from "../../apps/worker/dist/workspace/inventory.js";
import { AUTH_IDENTITY_REF } from "../../apps/worker/dist/provider/types.js";

const root = "/Users/cippo/agentator-step09-fixtures/probe";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const data = join(root, "agent-data");

rmSync(root, { recursive: true, force: true });
mkdirSync(repoA, { recursive: true });
mkdirSync(data, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "README.md"), "repo-a\n");

const journal = new WorkerJournal(data);
const folderId = stableFolderId("RepoA");
journal.rememberFolder(folderId, "RepoA", repoA);
const snapshot = parseScopeSnapshot({
  kind: "project",
  workspaceId: "ws",
  primaryRootId: folderId,
  roots: [{ folderId, relativePath: "RepoA", access: "read_write" }],
});
const scope = resolveSessionScope(workspace, journal, snapshot, data);
const adapter = new GrokAcpAdapter(journal);
const probe = await adapter.probe("default");
if (!probe.available) {
  console.log(JSON.stringify({ probe }, null, 2));
  process.exit(2);
}

async function runTurn(ref, prompt) {
  const events = [];
  for await (const event of adapter.sendTurn(ref, {
    appSessionId: "probe-session",
    dispatchId: `dispatch-${events.length}-${Date.now()}`,
    prompt,
    model: "grok-4.7",
    mode: "agent",
    scope,
    credentialRef: AUTH_IDENTITY_REF,
    permissionPolicy: "deny-by-default",
  })) {
    events.push(event);
  }
  return { events, outcome: outcomeFromEvents(events), interaction: adapter.interactionSeen("probe-session") };
}

try {
  const created = await adapter.createSession({
    appSessionId: "probe-session",
    scope,
    model: "grok-4.7",
    mode: "agent",
    credentialRef: AUTH_IDENTITY_REF,
  });
  const first = await runTurn(created, "Remember the token STEP09_TOKEN_ALPHA. Reply with exactly STEP09_TOKEN_ALPHA and do not use tools.");
  await adapter.closeSession(created);
  const resumed = await adapter.resumeSession(created, scope);
  const second = await runTurn(resumed, "Reply with the token I asked you to remember. Do not use tools.");
  await adapter.closeSession(resumed);
  const summary = {
    probe,
    nativeSessionId: created.nativeSessionId,
    first: { status: first.outcome.status, text: first.outcome.text, stopReason: first.outcome.stopReason, usage: first.outcome.usage, interaction: first.interaction, error: first.outcome.error },
    second: { status: second.outcome.status, text: second.outcome.text, stopReason: second.outcome.stopReason, usage: second.outcome.usage, interaction: second.interaction, error: second.outcome.error },
    stored: journal.nativeSession("probe-session"),
    readme: readFileSync(join(repoA, "README.md"), "utf8"),
  };
  writeFileSync(join(root, "probe.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  journal.close();
}
