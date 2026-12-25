import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const kind = process.argv[2];
const stateDir = process.argv[3];
if (!kind || !stateDir) {
  console.error("usage: node src/reconnect-kind.mjs <plan|permission> <stateDir>");
  process.exit(1);
}

const pendingPath = join(stateDir, "pending.json");
const started = Date.now();
let pending;
while (Date.now() - started < 180000) {
  try {
    pending = JSON.parse(await readFile(pendingPath, "utf8"));
    if (pending?.requestId) break;
  } catch {
    // Holder has not persisted the live request yet.
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
}
if (!pending?.requestId) throw new Error("no persisted live request");

const expected = kind === "plan" ? "_x.ai/exit_plan_mode" : "session/request_permission";
if (pending.method !== expected) {
  throw new Error(`expected ${expected}, got ${pending.method}`);
}

const providerResponse =
  kind === "plan"
    ? { outcome: "abandoned" }
    : {
        outcome: {
          outcome: "selected",
          optionId: "allow-once",
        },
      };

await writeFile(
  join(stateDir, "answer.json"),
  JSON.stringify(
    {
      requestId: pending.requestId,
      disconnected: true,
      reconnected: true,
      providerResponse,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify({ requestId: pending.requestId, method: pending.method, sessionId: pending.sessionId }, null, 2));
