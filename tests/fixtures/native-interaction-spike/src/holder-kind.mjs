import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const kind = process.argv[2];
const root = process.argv[3];
const stateDir = process.argv[4];
if (!kind || !root || !stateDir) {
  console.error("usage: node src/holder-kind.mjs <plan|permission> <cwd> <stateDir>");
  process.exit(1);
}

await mkdir(stateDir, { recursive: true });
const pendingPath = join(stateDir, "pending.json");
const answerPath = join(stateDir, "answer.json");
const resultPath = join(stateDir, "result.json");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAnswer(requestId, timeoutMs = 180000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const answer = JSON.parse(await readFile(answerPath, "utf8"));
      if (answer.requestId === requestId) return answer;
    } catch {
      // The proof client has not written an answer yet.
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for proof-client answer ${requestId}`);
}

const requests = [];
const client = new AcpClient({
  cwd: root,
  plan: kind === "plan",
  onRequest: async (msg) => {
    const requestId = `${msg.method}:${msg.id}`;
    const pending = redact({
      jsonRpcId: msg.id,
      method: msg.method,
      requestId,
      sessionId: msg.params?.sessionId ?? null,
      toolCallId: msg.params?.toolCallId ?? msg.params?.toolCall?.toolCallId ?? null,
      approvalId: msg.params?._meta?.approvalId ?? null,
      params: msg.params,
      live: true,
    });
    requests.push(pending);
    await writeFile(pendingPath, JSON.stringify(pending, null, 2));
    const answer = await waitForAnswer(requestId);
    return answer.providerResponse;
  },
}).start();

try {
  await client.initialize();
  const session = await client.newSession(root);
  await writeFile(
    join(stateDir, "session.json"),
    JSON.stringify({ sessionId: session.sessionId, pid: client.proc.pid, kind }, null, 2),
  );
  const prompt =
    kind === "plan"
      ? "Write a short native plan to append STEP03_PLAN_WAIT to README.md. Then request plan approval. Do not implement until the plan is approved."
      : "Create a file named wait-reconnect-permission.txt containing STEP03_PERM_RECONNECT. Use a file write or edit tool, not a shell redirect.";
  const result = await client.prompt(session.sessionId, prompt, 240000);
  await writeFile(
    resultPath,
    JSON.stringify(redact({ sessionId: session.sessionId, kind, result, requests }), null, 2),
  );
} catch (error) {
  await writeFile(
    resultPath,
    JSON.stringify({ error: String(error.message ?? error), stderrTail: client.stderr.slice(-1500), requests }, null, 2),
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
