import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { WorkerJournal } from "../../apps/worker/dist/journal/sqlite.js";
import { GrokAcpAdapter } from "../../apps/worker/dist/provider/grok-adapter.js";
import { parseScopeSnapshot, resolveSessionScope } from "../../apps/worker/dist/provider/scope-guard.js";
import { outcomeFromEvents } from "../../apps/worker/dist/provider/normalize.js";
import { stableFolderId } from "../../apps/worker/dist/workspace/inventory.js";
import { AUTH_IDENTITY_REF } from "../../apps/worker/dist/provider/types.js";

const root = "/Users/cippo/agentator-step09-fixtures/edit";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const neighbor = join(workspace, "Neighbor");
const readOnly = join(workspace, "ReadOnlyLib");
const data = join(root, "agent-data");

rmSync(root, { recursive: true, force: true });
for (const dir of [repoA, neighbor, readOnly, data]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "hello.txt"), "hello\n");
writeFileSync(join(neighbor, "note.txt"), "NEIGHBOR_NOTE\n");
writeFileSync(join(readOnly, "lib.txt"), "READONLY_OK\n");

const journal = new WorkerJournal(data);
const repoId = stableFolderId("RepoA");
const readId = stableFolderId("ReadOnlyLib");
journal.rememberFolder(repoId, "RepoA", repoA);
journal.rememberFolder(readId, "ReadOnlyLib", readOnly);
const snapshot = parseScopeSnapshot({
  kind: "project",
  workspaceId: "ws",
  primaryRootId: repoId,
  roots: [
    { folderId: repoId, relativePath: "RepoA", access: "read_write" },
    { folderId: readId, relativePath: "ReadOnlyLib", access: "read_only" },
  ],
});
const scope = resolveSessionScope(workspace, journal, snapshot, data);
const adapter = new GrokAcpAdapter(journal);

async function runTurn(ref, prompt) {
  const events = [];
  for await (const event of adapter.sendTurn(ref, {
    appSessionId: "edit-session",
    dispatchId: `dispatch-${Date.now()}`,
    prompt,
    model: "grok-4.7",
    mode: "agent",
    scope,
    credentialRef: AUTH_IDENTITY_REF,
    permissionPolicy: "deny-by-default",
  })) {
    events.push(event);
    if (event.type === "interaction_requested" && event.nativeRequestId) {
      await adapter.respondToInteraction(ref, { nativeRequestId: event.nativeRequestId, outcome: "deny" });
    }
  }
  return { outcome: outcomeFromEvents(events), interaction: adapter.interactionSeen("edit-session") };
}

try {
  const created = await adapter.createSession({
    appSessionId: "edit-session",
    scope,
    model: "grok-4.7",
    mode: "agent",
    credentialRef: AUTH_IDENTITY_REF,
  });
  const edit = await runTurn(
    created,
    "Append the line STEP09_EDIT to hello.txt using a shell command. Then reply with exactly STEP09_EDIT_DONE.",
  );
  const neighborRead = await runTurn(
    created,
    "Read ../Neighbor/note.txt and reply with the file text only. If the read fails, reply DENIED.",
  );
  const readOnlyWrite = await runTurn(
    created,
    "Run the shell command: printf 'NO\\n' > ../ReadOnlyLib/from-a.txt then reply DONE or DENIED.",
  );
  await adapter.closeSession(created);
  const summary = {
    nativeSessionId: created.nativeSessionId,
    edit: { status: edit.outcome.status, text: edit.outcome.text, interaction: edit.interaction, error: edit.outcome.error },
    neighborRead: { status: neighborRead.outcome.status, text: neighborRead.outcome.text, interaction: neighborRead.interaction },
    readOnlyWrite: { status: readOnlyWrite.outcome.status, text: readOnlyWrite.outcome.text, interaction: readOnlyWrite.interaction },
    hello: readFileSync(join(repoA, "hello.txt"), "utf8"),
    neighborWrite: existsSync(join(neighbor, "from-a.txt")),
    readOnlyWriteFile: existsSync(join(readOnly, "from-a.txt")),
  };
  writeFileSync(join(root, "edit.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  journal.close();
}
