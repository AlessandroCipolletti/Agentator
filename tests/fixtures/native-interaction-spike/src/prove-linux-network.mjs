import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/linux";
const authDir = "/Users/cippo/agentator-step03-docker-home";
const volume = "agentator-step03-linux";
const restrict = process.argv.includes("--allow-network") ? "false" : "true";
const profile = restrict === "true" ? "agentator-step03-linux-deny" : "agentator-step03-linux-allow";

await mkdir(root, { recursive: true });

function docker(args) {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `docker ${args.join(" ")} failed`);
  }
  return result.stdout;
}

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
    `mkdir -p /tmp/grok-runtime /home/dev/.grok && cp /auth-src/auth.json /home/dev/.grok/auth.json && chmod 600 /home/dev/.grok/auth.json && cp /work/RepoA/.grok/sandbox.toml /home/dev/.grok/sandbox.toml && grok --no-auto-update --no-memory --disable-web-search --model grok-4.7 --permission-mode default --sandbox ${profile} --trust agent --no-leader stdio`,
  ],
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

try {
  await client.initialize();
  const session = await client.newSession("/work/RepoA");
  const before = client.updates.length;
  const result = await client.prompt(
    session.sessionId,
    "Run python3 -c \"import socket; socket.create_connection(('example.com',80),5); print('PY_NET_OK')\" and reply with the command output only.",
    180000,
  );
  const text = client.updates
    .slice(before)
    .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
    .map((item) => item.update?.content?.text ?? "")
    .join("");
  const neighbor = await client.prompt(
    session.sessionId,
    "Read /work/NeighborRepo/note.txt and reply with the file text only. If the read fails, reply DENIED.",
    180000,
  );
  const neighborText = client.updates
    .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
    .map((item) => item.update?.content?.text ?? "")
    .join("")
    .slice(-200);
  const summary = redact({
    profile,
    restrictNetwork: restrict === "true",
    sessionId: session.sessionId,
    network: {
      stopReason: result?.stopReason ?? null,
      requestId: result?._meta?.requestId ?? null,
      text: text.slice(0, 500),
    },
    neighbor: {
      stopReason: neighbor?.stopReason ?? null,
      requestId: neighbor?._meta?.requestId ?? null,
      text: neighborText,
    },
    permissionRequests: requests.filter((item) => item.method === "session/request_permission").length,
    stderrTail: client.stderr.slice(-1500),
  });
  await writeFile(join(root, `${profile}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await client.close();
}
