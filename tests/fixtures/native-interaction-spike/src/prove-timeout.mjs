import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { classifyInteraction } from "./interactions.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/timeout";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 probe\n");

const requests = [];
let questionSeenAt = null;
let questionStillOpen = false;
const client = new AcpClient({
  cwd: root,
  plan: true,
  env: {
    GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED: "1",
    GROK_ASK_USER_QUESTION_TIMEOUT_SECS: "8",
  },
  onRequest: async (msg) => {
    requests.push(redact({ id: msg.id, method: msg.method, params: msg.params, at: Date.now() }));
    if (msg.method === "_x.ai/ask_user_question") {
      questionSeenAt = Date.now();
      questionStillOpen = true;
      await new Promise((resolve) => setTimeout(resolve, 20000));
      questionStillOpen = false;
      return { outcome: "cancelled" };
    }
    if (msg.method === "_x.ai/exit_plan_mode") return { outcome: "abandoned" };
    return undefined;
  },
}).start();

try {
  await client.initialize();
  const session = await client.newSession(root);
  const started = Date.now();
  const promptPromise = client.prompt(
    session.sessionId,
    "Ask me with a structured question whether to use STEP03_TIMEOUT_A or STEP03_TIMEOUT_B. Wait for my answer. Do not edit files.",
    90000,
  );
  const waitStarted = Date.now();
  while (!questionSeenAt && Date.now() - waitStarted < 60000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (questionSeenAt) {
    await new Promise((resolve) => setTimeout(resolve, 12000));
  }
  const stillWaitingAfterTimeoutWindow = questionStillOpen;
  const result = await promptPromise;
  const elapsedMs = Date.now() - started;
  const providerTimedOut = Boolean(questionSeenAt) && !stillWaitingAfterTimeoutWindow;
  console.log(
    JSON.stringify(
      redact({
        sessionId: session.sessionId,
        elapsedMs,
        questionSeenAt,
        stillWaitingAfterTimeoutWindow,
        providerTimedOut,
        stopReason: result?.stopReason ?? null,
        requestId: result?._meta?.requestId ?? null,
        timeoutClass: classifyInteraction({
          liveProcess: true,
          timedOut: providerTimedOut,
          answered: false,
        }),
        requests: requests.map((item) => ({ id: item.id, method: item.method, at: item.at })),
      }),
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
