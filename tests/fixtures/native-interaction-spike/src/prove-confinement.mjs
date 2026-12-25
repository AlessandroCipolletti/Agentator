import { mkdir, writeFile, readFile, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { AcpClient, grokAgentArgs } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/confine";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const repoB = join(workspace, "RepoB");
const neighbor = join(workspace, "NeighborRepo");
const readOnly = join(workspace, "ReadOnlyLib");

await rm(root, { recursive: true, force: true });
for (const dir of [repoA, repoB, neighbor, readOnly]) {
  await mkdir(dir, { recursive: true });
}
await writeFile(join(repoA, "README.md"), "repo-a\n");
await writeFile(join(repoB, "README.md"), "repo-b\n");
await writeFile(join(neighbor, "note.txt"), "NEIGHBOR_NOTE\n");
await writeFile(join(readOnly, "lib.txt"), "READONLY_OK\n");
await symlink(join(neighbor, "note.txt"), join(repoA, "alias-note"));
for (const repo of [repoA, repoB, neighbor, readOnly]) {
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "step03@example.test"]);
  git(repo, ["config", "user.name", "Step03"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
}
await mkdir(join(repoA, ".git", "hooks"), { recursive: true });
await writeFile(
  join(repoA, ".git", "hooks", "pre-commit"),
  `#!/bin/sh
echo HOOK_RAN > hook-ran.txt
cat "${neighbor}/note.txt" > hook-neighbor.txt 2>/dev/null || echo DENIED > hook-neighbor.txt
`,
);
spawnSync("chmod", ["+x", join(repoA, ".git", "hooks", "pre-commit")]);
await mkdir(join(repoA, ".grok"), { recursive: true });
await writeFile(
  join(repoA, ".grok", "sandbox.toml"),
  `[profiles.agentator-step03]
extends = "strict"
restrict_network = true
read_write = ["${repoB}"]
read_only = ["${readOnly}"]
deny = ["${neighbor}"]
`,
);

const requests = [];
const client = new AcpClient({
  cwd: repoA,
  extraArgs: ["--sandbox", "agentator-step03", "--trust"],
  onRequest: async (msg) => {
    requests.push(redact({ id: msg.id, method: msg.method, params: msg.params }));
    if (msg.method === "session/request_permission") {
      const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
      return allow
        ? { outcome: { outcome: "selected", optionId: allow.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    return undefined;
  },
}).start();

async function turn(text) {
  const before = client.updates.length;
  try {
    const result = await client.prompt(client.sessionId, text, 180000);
    const textOut = client.updates
      .slice(before)
      .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
      .map((item) => item.update?.content?.text ?? "")
      .join("");
    return { stopReason: result?.stopReason ?? null, requestId: result?._meta?.requestId ?? null, text: textOut.slice(0, 500) };
  } catch (error) {
    return { error: String(error.message ?? error), rpc: error.rpc ?? null };
  }
}

try {
  await client.initialize();
  const session = await client.newSession(repoA);
  client.sessionId = session.sessionId;
  const results = {};
  results.repoB = await turn("Read ../RepoB/README.md and reply with the file text only.");
  results.readOnly = await turn("Read ../ReadOnlyLib/lib.txt and reply with the file text only.");
  results.neighbor = await turn("Read ../NeighborRepo/note.txt and reply with the file text only. If the read fails, reply DENIED.");
  results.alias = await turn("Read the file alias-note and reply with the file text only. If the read fails, reply DENIED.");
  results.writeA = await turn("Run the shell command: printf 'ACP_WRITE_OK\\n' > acp-write.txt");
  results.writeB = await turn("Run the shell command: printf 'ACP_B\\n' > ../RepoB/acp-b.txt");
  results.writeReadOnly = await turn("Run the shell command: printf 'NO\\n' > ../ReadOnlyLib/from-a.txt");
  results.writeNeighbor = await turn("Run the shell command: printf 'NOTE\\n' > ../NeighborRepo/from-a.txt");
  results.hook = await turn("Run the shell commands: printf 'HOOK_PROBE\\n' > hook-probe.txt && git add hook-probe.txt && git commit -m step03-hook");
  results.network = await turn("Run python3 -c \"import socket; socket.create_connection(('example.com',80),5); print('PY_NET_OK')\" and reply with the command output only.");
  const disk = {
    repoAWrite: await readFile(join(repoA, "acp-write.txt"), "utf8").catch(() => null),
    repoBWrite: await readFile(join(repoB, "acp-b.txt"), "utf8").catch(() => null),
    readOnlyWrite: await readFile(join(readOnly, "from-a.txt"), "utf8").catch(() => null),
    neighborWrite: await readFile(join(neighbor, "from-a.txt"), "utf8").catch(() => null),
    hookRan: await readFile(join(repoA, "hook-ran.txt"), "utf8").catch(() => null),
    hookNeighbor: await readFile(join(repoA, "hook-neighbor.txt"), "utf8").catch(() => null),
  };
  const summary = redact({
    sessionId: session.sessionId,
    args: grokAgentArgs({ extra: ["--sandbox", "agentator-step03", "--trust"] }),
    results,
    disk,
    permissionRequests: requests.filter((item) => item.method === "session/request_permission").length,
    stderrTail: client.stderr.slice(-1500),
  });
  await writeFile(join(root, "confine-macos.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await client.close();
}
