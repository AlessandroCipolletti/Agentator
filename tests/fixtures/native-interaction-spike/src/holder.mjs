import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2];
const stateDir = process.argv[3];
if (!root || !stateDir) {
  console.error("usage: node src/holder.mjs <cwd> <stateDir>");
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
  plan: true,
  onRequest: async (msg) => {
    const requestId = `${msg.method}:${msg.id}`;
    const pending = redact({
      jsonRpcId: msg.id,
      method: msg.method,
      requestId,
      sessionId: msg.params?.sessionId ?? null,
      toolCallId: msg.params?.toolCallId ?? msg.params?.toolCall?.toolCallId ?? null,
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
    JSON.stringify({ sessionId: session.sessionId, pid: client.proc.pid }, null, 2),
  );
  const prompt =
    "There are two reasonable ways to add a one-line note to README.md: append STEP03_WAIT_A or append STEP03_WAIT_B. Ask me which one to use with a structured question before writing any plan. Do not edit files yet.";
  const result = await client.prompt(session.sessionId, prompt, 240000);
  await writeFile(
    resultPath,
    JSON.stringify(
      redact({
        sessionId: session.sessionId,
        result,
        requests,
      }),
      null,
      2,
    ),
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
