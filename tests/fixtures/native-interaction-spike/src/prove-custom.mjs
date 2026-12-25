import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/questions-custom";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 probe\n");

const requests = [];
const client = new AcpClient({
  cwd: root,
  plan: true,
  onRequest: async (msg) => {
    requests.push(redact({ id: msg.id, method: msg.method, params: msg.params }));
    if (msg.method === "_x.ai/ask_user_question" || msg.method === "x.ai/ask_user_question") {
      const answers = {};
      const annotations = {};
      for (const question of msg.params?.questions ?? []) {
        answers[question.question] = ["Other"];
        annotations[question.question] = { notes: "STEP03_CUSTOM" };
      }
      return { outcome: "accepted", answers, annotations };
    }
    if (msg.method === "_x.ai/exit_plan_mode") return { outcome: "abandoned" };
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
  const result = await client.prompt(
    session.sessionId,
    "Ask one structured question whose correct answer is not in a short preset list: what exact custom token should the plan mention? Allow a free-text or Other answer. Do not edit files.",
  );
  console.log(
    JSON.stringify(
      redact({
        sessionId: session.sessionId,
        stopReason: result?.stopReason ?? null,
        requestId: result?._meta?.requestId ?? null,
        questions: requests.filter((item) => /ask_user_question|ask_question/.test(item.method)),
        otherRequests: requests.filter((item) => !/ask_user_question|ask_question/.test(item.method)).map((item) => item.method),
      }),
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
