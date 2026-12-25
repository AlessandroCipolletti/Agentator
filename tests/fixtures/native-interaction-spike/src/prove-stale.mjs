import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient } from "./acp-client.mjs";
import { classifyInteraction, acceptAnswer } from "./interactions.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-fixtures/stale";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 probe\n");

let pending = null;
let resolvePending;
const pendingSeen = new Promise((resolve) => {
  resolvePending = resolve;
});

const client = new AcpClient({
  cwd: root,
  plan: true,
  onRequest: async (msg) => {
    pending = {
      jsonRpcId: msg.id,
      method: msg.method,
      requestId: `${msg.method}:${msg.id}`,
      sessionId: msg.params?.sessionId ?? null,
      toolCallId: msg.params?.toolCallId ?? null,
      params: msg.params,
    };
    resolvePending(pending);
    await new Promise(() => {});
  },
}).start();

await client.initialize();
const session = await client.newSession(root);
const promptPromise = client.prompt(
  session.sessionId,
  "Ask me with a structured question whether to append STEP03_STALE_A or STEP03_STALE_B to README.md. Do not edit files.",
  120000,
).catch((error) => ({ error: String(error.message ?? error) }));

const live = await Promise.race([
  pendingSeen,
  new Promise((_, reject) => setTimeout(() => reject(new Error("no live question")), 90000)),
]);

const liveClass = classifyInteraction({ liveProcess: true, answered: false });
client.proc.kill("SIGTERM");
await new Promise((resolve) => client.proc.once("exit", resolve));
const promptResult = await promptPromise;
const staleClass = classifyInteraction({ liveProcess: false, restarted: true, answered: false });

const store = new Map([[live.requestId, { state: staleClass }]]);
let staleAnswerRejected = false;
try {
  acceptAnswer(store, live.requestId, { optionId: "step03_stale_a" });
} catch (error) {
  staleAnswerRejected = /stale/.test(String(error.message));
}

const restarted = new AcpClient({ cwd: root, plan: true }).start();
await restarted.initialize();
const loaded = await restarted.request("session/load", {
  sessionId: session.sessionId,
  cwd: root,
  mcpServers: [],
});
await restarted.close();

console.log(
  JSON.stringify(
    redact({
      sessionId: session.sessionId,
      liveRequest: live,
      liveClass,
      afterRestartClass: staleClass,
      staleAnswerRejected,
      promptResult,
      loadAfterRestart: {
        sessionId: loaded?.sessionId ?? session.sessionId,
        currentModeId: loaded?.modes?.currentModeId ?? null,
      },
    }),
    null,
    2,
  ),
);
