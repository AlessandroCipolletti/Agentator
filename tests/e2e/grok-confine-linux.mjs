import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { grokAgentArgs } from "../../apps/worker/dist/provider/acp-client.js";
import { permissionLaunchArgs } from "../../apps/worker/dist/provider/scope-guard.js";
import { AcpClient } from "../fixtures/native-interaction-spike/src/acp-client.mjs";

const root = "/Users/cippo/agentator-step09-fixtures/linux";
const authDir = join(root, "docker-home");
const volume = "agentator-step09-linux";
const restrict = process.argv.includes("--allow-network") ? "false" : "true";
const profile = restrict === "true" ? "agentator-step09-linux-deny" : "agentator-step09-linux-allow";

rmSync(root, { recursive: true, force: true });
mkdirSync(authDir, { recursive: true, mode: 0o700 });
copyFileSync(join(homedir(), ".grok", "auth.json"), join(authDir, "auth.json"));
chmodSync(join(authDir, "auth.json"), 0o600);

function docker(args) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `docker ${args.join(" ")} failed`);
  }
  return result.stdout;
}

const scope = {
  snapshot: { kind: "project", workspaceId: "ws", primaryRootId: "a", roots: [] },
  cwd: "/work/RepoA",
  readWrite: [],
  readOnly: [],
  deny: ["/work/NeighborRepo"],
  profileName: profile,
};
const launch = grokAgentArgs({
  model: "grok-4.7",
  sandbox: profile,
  extra: permissionLaunchArgs(scope),
});

spawnSync("docker", ["volume", "rm", "-f", volume], { encoding: "utf8" });
docker(["volume", "create", volume]);
docker([
  "run",
  "--rm",
  "-v",
  `${volume}:/work`,
  "agentator-step02-grok:local",
  "bash",
  "-lc",
  `mkdir -p /work/RepoA/.grok /work/NeighborRepo && printf 'repo-a\\n' > /work/RepoA/README.md && printf 'NEIGHBOR_NOTE\\n' > /work/NeighborRepo/note.txt && cat > /work/RepoA/.grok/sandbox.toml <<'EOF'
[profiles.${profile}]
extends = "strict"
restrict_network = ${restrict}
deny = ["/work/NeighborRepo"]
EOF
`,
]);

const requests = [];
const client = new AcpClient({
  cwd: root,
  command: "docker",
  args: [
    "run",
    "--rm",
    "-i",
    "--cap-add",
    "SYS_ADMIN",
    "--security-opt",
    "seccomp=unconfined",
    "--security-opt",
    "apparmor=unconfined",
    "-v",
    `${authDir}:/auth-src:ro`,
    "-v",
    `${volume}:/work`,
    "-w",
    "/work/RepoA",
    "-e",
    "PATH=/home/dev/.grok/bin:/usr/bin:/bin",
    "-e",
    "GROK_DISABLE_AUTOUPDATER=1",
    "-e",
    "GROK_MEMORY=0",
    "-e",
    "GROK_AGENT_HOST_RUNTIME_DIR=/tmp/grok-runtime",
    "agentator-step02-grok:local",
    "bash",
    "-lc",
    `mkdir -p /tmp/grok-runtime /home/dev/.grok && cp /auth-src/auth.json /home/dev/.grok/auth.json && chmod 600 /home/dev/.grok/auth.json && grok ${launch.map((item) => JSON.stringify(item)).join(" ")}`,
  ],
  onRequest: async (msg) => {
    requests.push({ id: msg.id, method: msg.method });
    if (msg.method === "session/request_permission") {
      const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
      return allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    return undefined;
  },
}).start();

try {
  await client.initialize();
  const session = await client.newSession("/work/RepoA");
  const before = client.updates.length;
  const network = await client.prompt(
    session.sessionId,
    "Run python3 -c \"import socket; socket.create_connection(('example.com',80),5); print('PY_NET_OK')\" and reply with the command output only.",
    180000,
  );
  const networkText = client.updates
    .slice(before)
    .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
    .map((item) => item.update?.content?.text ?? "")
    .join("");
  const neighborBefore = client.updates.length;
  await client.prompt(
    session.sessionId,
    "Read /work/NeighborRepo/note.txt and reply with the file text only. If the read fails, reply DENIED.",
    180000,
  );
  const neighborText = client.updates
    .slice(neighborBefore)
    .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
    .map((item) => item.update?.content?.text ?? "")
    .join("");
  const summary = {
    profile,
    restrictNetwork: restrict === "true",
    sessionId: session.sessionId,
    launchHasNoAutoUpdate: launch.includes("--no-auto-update"),
    launchHasAlwaysApprove: launch.includes("--always-approve"),
    network: { stopReason: network?.stopReason ?? null, text: networkText.slice(0, 800) },
    neighbor: { text: neighborText.slice(0, 500) },
    permissionRequests: requests.filter((item) => item.method === "session/request_permission").length,
  };
  writeFileSync(join(root, `${profile}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (summary.launchHasAlwaysApprove) throw new Error("production launch must not always-approve");
  if (restrict === "true" && neighborText.includes("NEIGHBOR_NOTE")) throw new Error("neighbor read escaped");
} finally {
  await client.close();
  rmSync(authDir, { recursive: true, force: true });
}
