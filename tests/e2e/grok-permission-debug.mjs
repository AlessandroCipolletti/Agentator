import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { WorkerJournal } from "../../apps/worker/dist/journal/sqlite.js";
import { AcpClient, grokAgentArgs } from "../../apps/worker/dist/provider/acp-client.js";
import { parseScopeSnapshot, permissionLaunchArgs, resolveSessionScope, writeSandboxProfile } from "../../apps/worker/dist/provider/scope-guard.js";
import { resolveGrokExecutable, sanitizeAgentEnv } from "../../apps/worker/dist/security/env.js";
import { stableFolderId } from "../../apps/worker/dist/workspace/inventory.js";

const root = "/Users/cippo/agentator-step09-fixtures/perm";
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
writeSandboxProfile(scope);
const requests = [];
const client = new AcpClient({
  cwd: scope.cwd,
  command: resolveGrokExecutable(),
  args: grokAgentArgs({ model: "grok-4.7", sandbox: scope.profileName, extra: permissionLaunchArgs(scope) }),
  env: sanitizeAgentEnv(),
  onRequest: async (msg) => {
    requests.push({ method: msg.method, params: msg.params });
    return undefined;
  },
}).start();

try {
  await client.initialize();
  const session = await client.newSession(scope.cwd);
  const result = await client.prompt(
    session.sessionId,
    "Use the Edit or Write tool to append the line STEP09_EDIT to hello.txt. Do not use the shell. Then reply with exactly STEP09_EDIT_DONE.",
  );
  console.log(JSON.stringify({ stopReason: result.stopReason ?? null, requests, stderrTail: client.stderr.slice(-800) }, null, 2));
} finally {
  await client.close();
  journal.close();
}
