import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/questions-extra";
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
      for (const question of msg.params?.questions ?? []) {
        if (question.multiSelect) {
          answers[question.question] = (question.options ?? []).slice(0, 2).map((option) => option.label);
        } else if ((question.options ?? []).length === 0) {
          answers[question.question] = ["STEP03_CUSTOM"];
        } else {
          const custom = (question.options ?? []).find((option) => /other|custom/i.test(`${option.id} ${option.label}`));
          answers[question.question] = [custom?.label ?? question.options[0].label];
        }
      }
      return { outcome: "accepted", answers };
    }
    if (msg.method === "cursor/ask_question") {
      return {
        outcome: {
          outcome: "answered",
          answers: (msg.params?.questions ?? []).map((question) => ({
            questionId: question.id,
            selectedOptionIds: question.allowMultiple
              ? (question.options ?? []).slice(0, 2).map((option) => option.id)
              : [question.options?.[0]?.id].filter(Boolean),
          })),
        },
      };
    }
    if (msg.method === "_x.ai/exit_plan_mode" || msg.method === "cursor/create_plan") {
      return { outcome: "abandoned" };
    }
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
    "Ask me two structured questions before planning. First, a multi-select: which markers should the plan mention? Options: STEP03_M1, STEP03_M2, STEP03_M3. Second, a question that allows a custom answer: what one-word label should the plan use? Offer Other if you can. Do not edit files.",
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
