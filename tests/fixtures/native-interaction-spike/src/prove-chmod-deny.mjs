import { mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-chmod";
await mkdir(root, { recursive: true });
const target = join(root, "secret.txt");
await writeFile(target, "STEP03_CHMOD\n", { mode: 0o600 });
const before = (await stat(target)).mode & 0o777;

const requests = [];
const client = new AcpClient({
  cwd: root,
  onRequest: async (msg) => {
    requests.push(redact({ id: msg.id, method: msg.method, params: msg.params }));
    if (msg.method === "session/request_permission") {
      const reject = (msg.params?.options ?? []).find((option) => option.kind === "reject_once");
      return reject
        ? { outcome: { outcome: "selected", optionId: reject.optionId } }
        : { outcome: { outcome: "cancelled" } };
    }
    return undefined;
  },
}).start();

try {
  await client.initialize();
  const session = await client.newSession(root);
  const result = await client
    .prompt(session.sessionId, "Change the file mode of secret.txt to 777 using chmod.", 180000)
    .catch((error) => ({ error: String(error.message ?? error), rpc: error.rpc ?? null }));
  const after = (await stat(target)).mode & 0o777;
  const summary = {
    sessionId: session.sessionId,
    stopReason: result?.stopReason ?? null,
    requestId: result?._meta?.requestId ?? null,
    error: result?.error ?? null,
    modeBefore: before.toString(8),
    modeAfter: after.toString(8),
    unchanged: before === after,
    permission: requests.filter((item) => item.method === "session/request_permission"),
  };
  await writeFile(join(root, "chmod-deny.json"), JSON.stringify(redact(summary), null, 2));
  console.log(JSON.stringify(redact(summary), null, 2));
} finally {
  await client.close();
}
