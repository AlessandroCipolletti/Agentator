import { mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WorkerJournal } from "../../apps/worker/dist/journal/sqlite.js";
import { GrokAcpAdapter } from "../../apps/worker/dist/provider/grok-adapter.js";
import { parseScopeSnapshot, resolveSessionScope } from "../../apps/worker/dist/provider/scope-guard.js";
import { outcomeFromEvents } from "../../apps/worker/dist/provider/normalize.js";
import { stableFolderId } from "../../apps/worker/dist/workspace/inventory.js";
import { AUTH_IDENTITY_REF } from "../../apps/worker/dist/provider/types.js";

const root = "/Users/cippo/agentator-step09-fixtures/edit-answered";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const data = join(root, "agent-data");
rmSync(root, { recursive: true, force: true });
mkdirSync(repoA, { recursive: true });
mkdirSync(data, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "hello.txt"), "hello\n");

const journal = new WorkerJournal(data);
const folderId = stableFolderId("RepoA");
journal.rememberFolder(folderId, "RepoA", repoA);
const scope = resolveSessionScope(
  workspace,
  journal,
  parseScopeSnapshot({
    kind: "project",
    workspaceId: "ws",
    primaryRootId: folderId,
    roots: [{ folderId, relativePath: "RepoA", access: "read_write" }],
  }),
  data,
);
const adapter = new GrokAcpAdapter(journal, process.env, true);
const created = await adapter.createSession({
  appSessionId: "edit-session",
  scope,
  model: "grok-4.7",
  mode: "agent",
  credentialRef: AUTH_IDENTITY_REF,
});

const events = [];
const turn = (async () => {
  for await (const event of adapter.sendTurn(created, {
    appSessionId: "edit-session",
    dispatchId: "edit-dispatch",
    prompt: "Append the line STEP09_EDIT to hello.txt. Then reply with exactly STEP09_EDIT_DONE.",
    model: "grok-4.7",
    mode: "agent",
    scope,
    credentialRef: AUTH_IDENTITY_REF,
    permissionPolicy: "deny-by-default",
  })) {
    events.push(event);
    if (event.type === "interaction_requested") {
      await adapter.respondToInteraction(created, { nativeRequestId: event.nativeRequestId ?? "", outcome: "allow_once" });
    }
  }
})();

const started = Date.now();
let answered = false;
while (Date.now() - started < 120000 && !answered) {
  const pending = journal.db.prepare("SELECT native_request_id FROM pending_interactions ORDER BY created_at DESC LIMIT 1").get();
  if (pending?.native_request_id) {
    const receipt = await adapter.respondToInteraction(created, {
      nativeRequestId: String(pending.native_request_id),
      outcome: "allow_once",
    });
    answered = receipt.accepted === true;
  }
  if (!answered) await new Promise((resolve) => setTimeout(resolve, 100));
}
await turn;
await adapter.closeSession(created);
const outcome = outcomeFromEvents(events);
const summary = {
  nativeSessionId: created.nativeSessionId,
  status: outcome.status,
  text: outcome.text,
  hello: readFileSync(join(repoA, "hello.txt"), "utf8"),
};
writeFileSync(join(root, "edit-answered.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
journal.close();
