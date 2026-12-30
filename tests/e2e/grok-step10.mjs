import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `grok-step10-${Date.now()}`;
const hash = spawnSync("php", ["-r", "echo password_hash(stream_get_contents(STDIN), PASSWORD_DEFAULT);"], {
  input: password,
  encoding: "utf8",
}).stdout.trim();

const root = "/Users/cippo/agentator-step10-fixtures/e2e";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const remote = join(root, "remote");
const dataDir = join(root, "agent-data");
const secretFile = join(dataDir, "worker.secret");

rmSync(root, { recursive: true, force: true });
for (const dir of [repoA, remote, dataDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "hello.txt"), "hello\n");
spawnSync("git", ["init"], { cwd: remote, stdio: "ignore" });
writeFileSync(join(remote, "README.md"), "step10 fixture remote\n");
spawnSync("git", ["add", "README.md"], { cwd: remote, stdio: "ignore" });
spawnSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "-m", "init"], {
  cwd: remote,
  stdio: "ignore",
});

function startServer() {
  return spawn("php", ["-S", "127.0.0.1:18200", "-t", "apps/server/public", "apps/server/public/router.php"], {
    cwd: repo,
    stdio: "ignore",
    env: { ...process.env, APP_PASSWORD_HASH: hash },
  });
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch("http://127.0.0.1:18200/api/v1/health");
      if (response.ok) return;
    } catch {
      // retry
    }
    await delay(150);
  }
  throw new Error("PHP health endpoint did not start");
}

function cookieFrom(response) {
  const raw = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const header = raw.find((item) => item.startsWith("agentator_session=")) ?? response.headers.get("set-cookie") ?? "";
  const match = header.match(/agentator_session=([^;]*)/);
  return match?.[1] ?? "";
}

async function api(path, { method = "GET", body, cookie, csrf, extraHeaders = {} } = {}) {
  const headers = { Origin: "http://127.0.0.1:18200", ...extraHeaders };
  if (cookie) headers.Cookie = `agentator_session=${cookie}`;
  if (csrf) headers[CSRF_HEADER] = csrf;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = extraHeaders["Idempotency-Key"] ?? crypto.randomUUID();
  }
  const response = await fetch(`http://127.0.0.1:18200${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { response, payload: await response.json() };
}

async function login(alias) {
  const result = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: alias },
  });
  assert.equal(result.response.status, 200);
  return { cookie: cookieFrom(result.response), csrf: result.payload.data.csrfToken };
}

async function waitFor(predicate, attempts = 120, ms = 500) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await predicate();
    if (value) return value;
    await delay(ms);
  }
  return null;
}

async function currentRevision(sessionId, cookie) {
  const session = await api(`/api/v1/sessions/${sessionId}`, { cookie });
  return session.payload.data.revision;
}

async function sendPrompt(sessionId, cookie, csrf, text, clientMessageId, mode, model) {
  const revision = await currentRevision(sessionId, cookie);
  return api(`/api/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    body: {
      text,
      selection: { kind: "native", mode },
      model: { id: model, speed: "standard" },
      catalogueRevision: 1,
      attachmentIds: [],
      clientMessageId,
      expectedSessionRevision: revision,
    },
    cookie,
    csrf,
  });
}

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Grok Step 10 worker", "0.0.0");
echo json_encode($enrolled);
`], { cwd: repo, encoding: "utf8" });
assert.equal(enrolled.status, 0, enrolled.stderr);
const worker = JSON.parse(enrolled.stdout);
writeFileSync(secretFile, worker.secret + "\n", { mode: 0o600 });

let server = startServer();
let workerProc = null;

function startWorker() {
  return spawn("node", ["apps/worker/dist/cli.js", "start"], {
    cwd: repo,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: "http://127.0.0.1:18200",
      WORKER_ID: worker.installationId,
      WORKER_SECRET_REF: `file:${secretFile}`,
      WORKSPACE_ROOT: workspace,
      MAX_CONCURRENT_SESSIONS: "1",
      POLL_INTERVAL_MS: "400",
      GROK_ADAPTER: "acp-stdio",
      AGENT_DATA_DIR: dataDir,
      FIXTURE_CLONE_REMOTE: remote,
    },
    stdio: "ignore",
  });
}

try {
  await waitForHealth();
  const owner = await login("Grok step 10");
  const other = await login("Grok step 10 tab");
  workerProc = startWorker();
  const folders = await waitFor(async () => {
    const page = await api("/api/v1/workspace/folders", { cookie: owner.cookie });
    const items = page.payload.data?.items ?? [];
    return items.some((item) => item.relativePath === "RepoA") ? items : null;
  });
  assert.ok(folders, "production worker published fixture inventory");

  const catalogue = await api("/api/v1/capabilities", { cookie: owner.cookie });
  assert.equal(catalogue.response.status, 200);
  assert.equal(catalogue.payload.data.defaultModel, "grok-4.7");
  assert.deepEqual(catalogue.payload.data.models.map((item) => item.id), ["grok-4.7", "grok-4.6", "composer-2.5"]);

  const rejected = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Reject model session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const badSend = await sendPrompt(
    rejected.payload.data.id,
    owner.cookie,
    owner.csrf,
    "This should not dispatch.",
    "bad-model",
    "agent",
    "claude-opus-5",
  );
  assert.equal(badSend.response.status, 400);
  assert.equal(badSend.payload.error.details.reason, "unsupported_capability");

  const created = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Step 10 Plan Agent session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(created.response.status, 200, JSON.stringify(created.payload));
  const session = created.payload.data;
  assert.equal(session.scopeSnapshot.kind, "global");

  const planSend = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Create a short native plan to append STEP10_OK to RepoA/hello.txt. Do not edit any files. Reply with STEP10_PLAN_OK when the plan is saved.",
    "plan-1",
    "plan",
    "grok-4.7",
  );
  assert.equal(planSend.response.status, 200, JSON.stringify(planSend.payload));
  const planReply = await waitFor(async () => {
    const pending = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
    for (const item of pending.payload.data?.items ?? []) {
      const body = item.kind === "plan_review"
        ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, outcome: "abandoned" }
        : item.kind === "permission"
          ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, decision: "deny" }
          : {
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              answers: (item.schema?.questions ?? []).map((question) => ({
                questionId: question.id,
                selectedOptionIds: question.options?.[0]?.id ? [question.options[0].id] : [],
                customText: question.options?.[0]?.id ? undefined : "STEP10",
              })),
            };
      await api(`/api/v1/interactions/${item.id}/answer`, {
        method: "POST",
        body,
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
    }
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.find((item) => item.role === "assistant") ?? null;
  }, 180, 1000);
  assert.ok(planReply, "native Plan turn produced a final response");
  const planMessages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
  const planOwner = planMessages.payload.data.items.find((item) => item.role === "owner");
  const planAssistant = planMessages.payload.data.items.find((item) => item.role === "assistant");
  assert.equal(planOwner.modelId, "grok-4.7");
  assert.equal(planOwner.mode, "plan");
  assert.equal(typeof planAssistant.artifact?.relativePath, "string", JSON.stringify(planAssistant));
  assert.equal(planAssistant.artifact.relativePath.endsWith(".plan.md"), true);
  assert.equal(existsSync(join(workspace, planAssistant.artifact.relativePath)), true);
  assert.equal(readFileSync(join(repoA, "hello.txt"), "utf8").includes("STEP10_OK"), false, "Plan Mode did not implement the change");

  const agentSend = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Stay in this same conversation. Do not edit files. Reply with exactly STEP10_AGENT_OK.",
    "agent-1",
    "agent",
    "grok-4.6",
  );
  assert.equal(agentSend.response.status, 200, JSON.stringify(agentSend.payload));
  const agentReply = await waitFor(async () => {
    const pending = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
    for (const item of pending.payload.data?.items ?? []) {
      const body = item.kind === "permission"
        ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, decision: "deny" }
        : item.kind === "plan_review"
          ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, outcome: "abandoned" }
          : {
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              answers: (item.schema?.questions ?? []).map((question) => ({
                questionId: question.id,
                selectedOptionIds: question.options?.[0]?.id ? [question.options[0].id] : [],
                customText: question.options?.[0]?.id ? undefined : "STEP10",
              })),
            };
      await api(`/api/v1/interactions/${item.id}/answer`, {
        method: "POST",
        body,
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
    }
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.find((item) => item.role === "assistant" && String(item.content).includes("STEP10_AGENT_OK")) ?? null;
  }, 180, 1000);
  assert.ok(agentReply, "same session switched from Plan to Agent");
  assert.equal(agentReply.modelId, "grok-4.6");
  assert.equal(agentReply.mode, "agent");
  const resumed = await api(`/api/v1/sessions/${session.id}`, { cookie: owner.cookie });
  assert.equal(typeof resumed.payload.data.nativeSessionRef, "string");

  const otherView = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: other.cookie });
  assert.equal(
    otherView.payload.data.items.some((item) => item.artifact?.relativePath === planAssistant.artifact.relativePath),
    true,
    "second client sees the plan artifact reference",
  );

  const createdFolder = await api("/api/v1/workspace/create-folder", {
    method: "POST",
    body: { destination: "CreatedByStep10" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(createdFolder.response.status, 200, JSON.stringify(createdFolder.payload));
  const cloned = await api("/api/v1/workspace/clone", {
    method: "POST",
    body: { destination: "ClonedByStep10", url: "https://example.invalid/step10.git" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(cloned.response.status, 200, JSON.stringify(cloned.payload));
  const mutated = await waitFor(async () => {
    const page = await api("/api/v1/workspace/folders", { cookie: owner.cookie });
    const items = page.payload.data?.items ?? [];
    return items.some((item) => item.relativePath === "CreatedByStep10") && items.some((item) => item.relativePath === "ClonedByStep10")
      ? items
      : null;
  }, 40, 500);
  assert.ok(mutated, "inventory refreshed after create and clone");
  assert.equal(existsSync(join(workspace, "CreatedByStep10")), true);
  assert.equal(existsSync(join(workspace, "ClonedByStep10", "README.md")), true);

  const forbidden = await api("/api/v1/workspace/create-folder", {
    method: "POST",
    body: { destination: "../escape" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(forbidden.response.status, 400);

  const summary = {
    nativeSessionRef: resumed.payload.data.nativeSessionRef,
    planModel: planOwner.modelId,
    planMode: planOwner.mode,
    planArtifact: planAssistant.artifact,
    planReply: planAssistant.content,
    agentModel: agentReply.modelId,
    agentMode: agentReply.mode,
    agentReply: agentReply.content,
    created: existsSync(join(workspace, "CreatedByStep10")),
    cloned: existsSync(join(workspace, "ClonedByStep10", "README.md")),
  };
  writeFileSync(join(root, "e2e.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
