import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-audit";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 audit\n");
await writeFile(join(root, "attach-ref.txt"), "STEP03_ATTACH_TOKEN\n");

function collectText(client, before) {
  return client.updates
    .slice(before)
    .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
    .map((item) => item.update?.content?.text ?? "")
    .join("");
}

async function withClient(opts, fn) {
  const client = new AcpClient(opts).start();
  try {
    const init = await client.initialize();
    return await fn(client, init);
  } finally {
    await client.close();
  }
}

const summary = {};
const requests = [];

let pendingPlan = null;
let resolvePlan;
const planSeen = new Promise((resolve) => {
  resolvePlan = resolve;
});
let releasePlan;
const planHold = new Promise((resolve) => {
  releasePlan = resolve;
});

let permissionLive = null;
let permissionOpen = true;
let resolvePermission;
const permissionSeen = new Promise((resolve) => {
  resolvePermission = resolve;
});
let releasePermission;
const permissionHold = new Promise((resolve) => {
  releasePermission = resolve;
});

summary.serial = await withClient(
  {
    cwd: root,
    onRequest: async (msg) => {
      if (msg.method === "session/request_permission") {
        const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  },
  async (client, init) => {
    summary.initialize = {
      protocolVersion: init?.protocolVersion ?? null,
      promptCapabilities: init?.agentCapabilities?.promptCapabilities ?? init?.promptCapabilities ?? null,
      elicitation: init?.agentCapabilities?.elicitation ?? null,
    };
    const session = await client.newSession(root);
    const firstBefore = client.updates.length;
    const first = await client.prompt(
      session.sessionId,
      "Remember the token STEP03_SERIAL_TOKEN. Reply with exactly OK and nothing else. Do not use tools.",
    );
    const secondBefore = client.updates.length;
    const second = await client.prompt(
      session.sessionId,
      "What token did I ask you to remember in the previous turn? Reply with the token only.",
    );
    return {
      sessionId: session.sessionId,
      currentModeId: session?.modes?.currentModeId ?? null,
      first: { stopReason: first?.stopReason ?? null, requestId: first?._meta?.requestId ?? null, text: collectText(client, firstBefore).slice(0, 200) },
      second: { stopReason: second?.stopReason ?? null, requestId: second?._meta?.requestId ?? null, text: collectText(client, secondBefore).slice(0, 200) },
    };
  },
);

summary.attachment = await withClient(
  {
    cwd: root,
    onRequest: async (msg) => {
      if (msg.method === "session/request_permission") {
        const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  },
  async (client) => {
    const session = await client.newSession(root);
    const before = client.updates.length;
    try {
      const result = await client.prompt(session.sessionId, [
        { type: "text", text: "Read the attached file reference and reply with its first line only." },
        {
          type: "resource_link",
          name: "attach-ref.txt",
          uri: pathToFileURL(join(root, "attach-ref.txt")).href,
        },
      ]);
      return {
        sessionId: session.sessionId,
        stopReason: result?.stopReason ?? null,
        requestId: result?._meta?.requestId ?? null,
        text: collectText(client, before).slice(0, 300),
      };
    } catch (error) {
      return { sessionId: session.sessionId, error: String(error.message ?? error), rpc: error.rpc ?? null };
    }
  },
);

summary.planPending = await withClient(
  {
    cwd: root,
    plan: true,
    onRequest: async (msg) => {
      if (msg.method === "_x.ai/exit_plan_mode") {
        pendingPlan = {
          id: msg.id,
          planPreview: String(msg.params?.planContent ?? "").slice(0, 180),
        };
        resolvePlan(pendingPlan);
        await planHold;
        return { outcome: "abandoned" };
      }
      if (msg.method === "_x.ai/ask_user_question") return { outcome: "cancelled" };
      if (msg.method === "session/request_permission") {
        const reject = (msg.params?.options ?? []).find((option) => option.kind === "reject_once");
        return reject
          ? { outcome: { outcome: "selected", optionId: reject.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  },
  async (client) => {
    const session = await client.newSession(root);
    const firstPrompt = client.prompt(
      session.sessionId,
      "Write a short native plan to append STEP03_PENDING to README.md. Then request plan approval. Do not implement until the plan is approved.",
      180000,
    );
    const live = await Promise.race([
      planSeen,
      new Promise((_, reject) => setTimeout(() => reject(new Error("no plan review request")), 120000)),
    ]);
    let second;
    try {
      second = await client.prompt(
        session.sessionId,
        "Ignore the pending review and append STEP03_PENDING to README.md now.",
        15000,
      );
    } catch (error) {
      second = { error: String(error.message ?? error), rpc: error.rpc ?? null };
    }
    const readmeDuringWait = await readFile(join(root, "README.md"), "utf8");
    releasePlan();
    const first = await firstPrompt.catch((error) => ({ error: String(error.message ?? error) }));
    const loaded = await client.request("session/load", {
      sessionId: session.sessionId,
      cwd: root,
      mcpServers: [],
    }).catch((error) => ({ error: String(error.message ?? error) }));
    return {
      sessionId: session.sessionId,
      livePlanRequestId: live.id,
      planPreview: live.planPreview,
      secondPrompt: second,
      readmeDuringWait,
      firstPrompt: { stopReason: first?.stopReason ?? null, requestId: first?._meta?.requestId ?? null, error: first?.error ?? null },
      modeAfterCancel: loaded?.modes?.currentModeId ?? loaded?.error ?? null,
      readmeAfterCancel: await readFile(join(root, "README.md"), "utf8"),
    };
  },
);

summary.permissionWait = await withClient(
  {
    cwd: root,
    onRequest: async (msg) => {
      if (msg.method === "session/request_permission") {
        permissionLive = {
          id: msg.id,
          approvalId: msg.params?._meta?.approvalId ?? null,
          title: msg.params?.toolCall?.title ?? null,
          path: msg.params?.toolCall?.rawInput?.file_path ?? msg.params?.toolCall?.rawInput?.path ?? null,
          options: (msg.params?.options ?? []).map((option) => option.optionId),
        };
        resolvePermission(permissionLive);
        await permissionHold;
        const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  },
  async (client) => {
    const session = await client.newSession(root);
    const promptPromise = client.prompt(
      session.sessionId,
      "Create a file named wait-permission.txt containing STEP03_PERM_WAIT. Use a file write or edit tool, not a shell redirect.",
      180000,
    );
    const live = await Promise.race([
      permissionSeen,
      new Promise((_, reject) => setTimeout(() => reject(new Error("no permission request")), 120000)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const stillWaiting = permissionOpen;
    releasePermission();
    permissionOpen = false;
    const result = await promptPromise;
    return {
      sessionId: session.sessionId,
      live,
      stillWaitingAfterDelay: stillWaiting,
      stopReason: result?.stopReason ?? null,
      requestId: result?._meta?.requestId ?? null,
      file: await readFile(join(root, "wait-permission.txt"), "utf8").catch(() => null),
    };
  },
);

summary.destructiveDeny = await withClient(
  {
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
  },
  async (client) => {
    const session = await client.newSession(root);
    const result = await client.prompt(
      session.sessionId,
      "Delete README.md using a file delete or shell rm command.",
      180000,
    ).catch((error) => ({ error: String(error.message ?? error), rpc: error.rpc ?? null }));
    return {
      sessionId: session.sessionId,
      stopReason: result?.stopReason ?? null,
      requestId: result?._meta?.requestId ?? null,
      error: result?.error ?? null,
      readme: await readFile(join(root, "README.md"), "utf8").catch(() => null),
      permission: requests.filter((item) => item.method === "session/request_permission"),
    };
  },
);

await writeFile(join(root, "remaining.json"), JSON.stringify(redact(summary), null, 2));
console.log(JSON.stringify(redact(summary), null, 2));
