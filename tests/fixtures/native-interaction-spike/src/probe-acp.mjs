import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/probe";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 probe\n");

const requests = [];
const client = new AcpClient({
  cwd: root,
  plan: process.argv.includes("--plan") || process.argv.includes("--plan-review"),
  onRequest: async (msg) => {
    requests.push(redact({ id: msg.id, method: msg.method, params: msg.params }));
    if (msg.method === "session/request_permission") {
      const options = msg.params?.options ?? [];
      const reject = options.find((option) => option.kind === "reject_once") ?? options.find((option) => /reject|deny/i.test(option.optionId ?? option.name ?? ""));
      if (process.argv.includes("--allow")) {
        const allow = options.find((option) => option.kind === "allow_once") ?? options[0];
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      }
      if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
      return { outcome: { outcome: "cancelled" } };
    }
    if (msg.method === "elicitation/create") {
      return { action: "decline" };
    }
    if (msg.method === "_x.ai/ask_user_question" || msg.method === "x.ai/ask_user_question") {
      const question = msg.params?.questions?.[0];
      const option = question?.options?.[0];
      if (!question || !option) return { outcome: "cancelled" };
      return {
        outcome: "accepted",
        answers: { [question.question]: [option.label] },
      };
    }
    if (msg.method === "cursor/ask_question") {
      const question = msg.params?.questions?.[0];
      const option = question?.options?.[0];
      if (!question || !option) return { outcome: { outcome: "cancelled" } };
      return {
        outcome: {
          outcome: "answered",
          answers: [{ questionId: question.id, selectedOptionIds: [option.id] }],
        },
      };
    }
    if (
      msg.method === "_x.ai/exit_plan_mode" ||
      msg.method === "x.ai/exit_plan_mode" ||
      msg.method === "cursor/create_plan"
    ) {
      if (process.argv.includes("--approve-plan")) return { outcome: "approved" };
      if (process.argv.includes("--revise-plan")) {
        return { outcome: "request_changes", feedback: "Revise the plan to mention STEP03_REVISE." };
      }
      return { outcome: "abandoned" };
    }
    return undefined;
  },
}).start();

try {
  const init = await client.initialize();
  const session = await client.newSession(root);
  const prompt = process.argv.includes("--plan-review")
    ? "Write a short native plan to append STEP03_PLAN to README.md. Then request plan approval. Do not implement until the plan is approved."
    : process.argv.includes("--plan")
      ? "There are two reasonable ways to add a one-line note to README.md: append STEP03_A or append STEP03_B. Ask me which one to use with a structured question before writing any plan. Do not edit files yet."
      : "Create a file named permission-probe.txt containing STEP03_PERM. Use a file write or edit tool, not a shell redirect.";
  const result = await client.prompt(session.sessionId, prompt);
  const summary = redact({
    initCapabilities: init?.agentCapabilities ?? init,
    authMethods: init?.authMethods ?? null,
    session,
    result,
    requests,
    inboundMethods: client.inbound.map((item) => item.method ?? item.direction),
    updates: client.updates.map((item) => item.update?.sessionUpdate ?? item),
    stderrTail: client.stderr.slice(-1500),
  });
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    error: String(error.message ?? error),
    rpc: error.rpc ?? null,
    requests,
    inbound: client.inbound,
    stderrTail: client.stderr.slice(-2000),
  }, null, 2));
  process.exitCode = 1;
} finally {
  await client.close();
}
