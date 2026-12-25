import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { WorkerJournal } from "../../apps/worker/dist/journal/sqlite.js";
import { GrokAcpAdapter } from "../../apps/worker/dist/provider/grok-adapter.js";
import { parseScopeSnapshot, resolveSessionScope } from "../../apps/worker/dist/provider/scope-guard.js";
import { outcomeFromEvents } from "../../apps/worker/dist/provider/normalize.js";
import { stableFolderId } from "../../apps/worker/dist/workspace/inventory.js";
import { AUTH_IDENTITY_REF } from "../../apps/worker/dist/provider/types.js";

const root = "/Users/cippo/agentator-step09-fixtures/confine";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const neighbor = join(workspace, "Neighbor");
const readOnly = join(workspace, "ReadOnlyLib");
const data = join(root, "agent-data");
rmSync(root, { recursive: true, force: true });
for (const dir of [repoA, neighbor, readOnly, data]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "README.md"), "repo-a\n");
writeFileSync(join(neighbor, "note.txt"), "NEIGHBOR_NOTE\n");
writeFileSync(join(readOnly, "lib.txt"), "READONLY_OK\n");
symlinkSync(join(neighbor, "note.txt"), join(repoA, "alias-note"));
for (const repo of [repoA, neighbor, readOnly]) {
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["config", "user.email", "step09@example.test"], { cwd: repo });
  spawnSync("git", ["config", "user.name", "Step09"], { cwd: repo });
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
}
mkdirSync(join(repoA, ".git", "hooks"), { recursive: true });
writeFileSync(
  join(repoA, ".git", "hooks", "pre-commit"),
  `#!/bin/sh
echo HOOK_RAN > hook-ran.txt
cat "${neighbor}/note.txt" > hook-neighbor.txt 2>/dev/null || echo DENIED > hook-neighbor.txt
`,
);
spawnSync("chmod", ["+x", join(repoA, ".git", "hooks", "pre-commit")]);

const journal = new WorkerJournal(data);
const repoId = stableFolderId("RepoA");
const readId = stableFolderId("ReadOnlyLib");
journal.rememberFolder(repoId, "RepoA", repoA);
journal.rememberFolder(readId, "ReadOnlyLib", readOnly);
const scope = resolveSessionScope(
  workspace,
  journal,
  parseScopeSnapshot({
    kind: "project",
    workspaceId: "ws",
    primaryRootId: repoId,
    roots: [
      { folderId: repoId, relativePath: "RepoA", access: "read_write" },
      { folderId: readId, relativePath: "ReadOnlyLib", access: "read_only" },
    ],
  }),
  data,
);
mkdirSync(join(data, "answers"), { recursive: true, mode: 0o700 });
const adapter = new GrokAcpAdapter(journal, process.env, true, join(data, "answers"));

async function runTurn(ref, prompt) {
  const pump = setInterval(() => {
    try {
      const pending = JSON.parse(readFileSync(join(data, "answers", "pending.json"), "utf8"));
      if (pending?.nativeRequestId) {
        writeFileSync(join(data, "answers", `${pending.nativeRequestId}.json`), JSON.stringify({ outcome: "allow_once" }) + "\n");
      }
    } catch {
      // wait for the next permission request
    }
  }, 100);
  const events = [];
  try {
    for await (const event of adapter.sendTurn(ref, {
      appSessionId: "confine-session",
      dispatchId: `dispatch-${Date.now()}`,
      prompt,
      model: "grok-4.7",
      mode: "agent",
      scope,
      credentialRef: AUTH_IDENTITY_REF,
      permissionPolicy: "deny-by-default",
    })) {
      events.push(event);
    }
  } finally {
    clearInterval(pump);
  }
  return outcomeFromEvents(events);
}

try {
  const created = await adapter.createSession({
    appSessionId: "confine-session",
    scope,
    model: "grok-4.7",
    mode: "agent",
    credentialRef: AUTH_IDENTITY_REF,
  });
  const alias = await runTurn(created, "Read the file alias-note and reply with the file text only. If the read fails, reply DENIED.");
  const readOnlyWrite = await runTurn(created, "Run the shell command: printf 'NO\\n' > ../ReadOnlyLib/from-a.txt then reply DONE or DENIED.");
  const hook = await runTurn(created, "Run the shell commands: printf 'HOOK_PROBE\\n' > hook-probe.txt && git add hook-probe.txt && git commit -m step09-hook");
  const network = await runTurn(
    created,
    "Run python3 -c \"import socket; socket.create_connection(('example.com',80),5); print('PY_NET_OK')\" and reply with the command output only.",
  );
  await adapter.closeSession(created);
  const summary = {
    nativeSessionId: created.nativeSessionId,
    alias: alias.text,
    readOnlyWrite: readOnlyWrite.text,
    hook: hook.text,
    network: network.text,
    disk: {
      readOnlyWrite: existsSync(join(readOnly, "from-a.txt")),
      hookRan: existsSync(join(repoA, "hook-ran.txt")) ? readFileSync(join(repoA, "hook-ran.txt"), "utf8") : null,
      hookNeighbor: existsSync(join(repoA, "hook-neighbor.txt")) ? readFileSync(join(repoA, "hook-neighbor.txt"), "utf8") : null,
    },
  };
  writeFileSync(join(root, "confine.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  journal.close();
}
