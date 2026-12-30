import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `waiting-e2e-${Date.now()}`;
const hash = spawnSync("php", ["-r", "echo password_hash(stream_get_contents(STDIN), PASSWORD_DEFAULT);"], {
  input: password,
  encoding: "utf8",
}).stdout.trim();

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

async function waitFor(predicate, attempts = 60, ms = 250) {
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

async function sendPrompt(sessionId, cookie, csrf, text, clientMessageId) {
  const revision = await currentRevision(sessionId, cookie);
  return api(`/api/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    body: {
      text,
      selection: { kind: "native", mode: "agent" },
      model: { id: "fixture", speed: "standard" },
      attachmentIds: [],
      clientMessageId,
      expectedSessionRevision: revision,
    },
    cookie,
    csrf,
  });
}

const workspace = mkdtempSync(join(tmpdir(), "agentator-waiting-ws-"));
const dataDir = mkdtempSync(join(tmpdir(), "agentator-waiting-data-"));
mkdirSync(join(workspace, "RepoA"));
writeFileSync(join(workspace, "RepoA", "README.md"), "fixture\n");
const secretFile = join(dataDir, "worker.secret");

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Waiting E2E worker", "0.0.0");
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
      MAX_CONCURRENT_SESSIONS: "2",
      POLL_INTERVAL_MS: "400",
      GROK_ADAPTER: "fixture",
      AGENT_DATA_DIR: dataDir,
      FIXTURE_ADAPTER: "1",
    },
    stdio: "ignore",
  });
}

try {
  await waitForHealth();
  const owner = await login("Waiting e2e");
  workerProc = startWorker();
  const online = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie: owner.cookie });
    return page.payload.data.worker?.reachability === "online" ? page : null;
  });
  assert.ok(online, "fixture worker is online before the wait");

  const created = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Waiting fixture session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(created.response.status, 200, JSON.stringify(created.payload));
  const session = created.payload.data;
  const asked = await sendPrompt(session.id, owner.cookie, owner.csrf, "FIXTURE_ASK overnight", "wait-1");
  assert.equal(asked.response.status, 200, JSON.stringify(asked.payload));
  const pending = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
    return list.payload.data.items?.[0] ?? null;
  });
  assert.ok(pending, "fixture wait persists a pending question");

  const follow = await sendPrompt(session.id, owner.cookie, owner.csrf, "queued behind wait", "wait-follow");
  assert.equal(follow.response.status, 200, JSON.stringify(follow.payload));
  const queued = await api(`/api/v1/sessions/${session.id}/queue`, { cookie: owner.cookie });
  assert.ok((queued.payload.data.pending ?? []).length >= 1, "manual follow-up stays queued behind the wait");

  server.kill("SIGTERM");
  await delay(400);
  server = startServer();
  await waitForHealth();
  const afterRestart = await login("Waiting e2e after PHP restart");
  const retained = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: afterRestart.cookie });
  assert.equal(retained.payload.data.items.length, 1, "PHP restart retains the pending interaction");
  const retainedQueue = await api(`/api/v1/sessions/${session.id}/queue`, { cookie: afterRestart.cookie });
  assert.ok((retainedQueue.payload.data.pending ?? []).length >= 1, "PHP restart retains the queued manual message");

  const answered = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: retained.payload.data.items[0].revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
    },
    cookie: afterRestart.cookie,
    csrf: afterRestart.csrf,
  });
  assert.equal(answered.response.status, 200, JSON.stringify(answered.payload));
  assert.equal(answered.payload.data.state, "answered");
  const continued = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: afterRestart.cookie });
    return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("answered"));
  });
  assert.ok(continued, "later answer continues the same fixture wait");
  const followDone = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: afterRestart.cookie });
    return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("queued behind wait"));
  });
  assert.ok(followDone, "queued manual message runs after the wait");

  const createdB = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Killed wait session" },
    cookie: afterRestart.cookie,
    csrf: afterRestart.csrf,
  });
  const sessionB = createdB.payload.data;
  await sendPrompt(sessionB.id, afterRestart.cookie, afterRestart.csrf, "FIXTURE_ASK kill", "wait-kill");
  const pendingB = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${sessionB.id}&state=pending`, { cookie: afterRestart.cookie });
    return list.payload.data.items?.[0] ?? null;
  });
  assert.ok(pendingB, "second wait is pending before the worker kill");
  workerProc.kill("SIGKILL");
  workerProc = null;
  const stale = await waitFor(async () => {
    await api("/api/v1/workspace", { cookie: afterRestart.cookie });
    const sessionView = await api(`/api/v1/sessions/${sessionB.id}`, { cookie: afterRestart.cookie });
    const list = await api(`/api/v1/interactions?sessionId=${sessionB.id}`, { cookie: afterRestart.cookie });
    const item = list.payload.data.items?.[0];
    return item?.state === "stale" ? { sessionView, item } : null;
  }, 160, 250);
  assert.ok(stale, "worker kill during wait marks the request stale or recovering");
  const staleAnswer = await api(`/api/v1/interactions/${pendingB.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: pendingB.revision,
      nativeRequestId: pendingB.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
    },
    cookie: afterRestart.cookie,
    csrf: afterRestart.csrf,
  });
  assert.equal(stale.item?.state, "stale", "worker kill marks the waiting request stale");
  assert.equal(staleAnswer.response.status, 409, "a stale native request cannot receive a new approval");

  const createdC = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Ctrl+C queue session" },
    cookie: afterRestart.cookie,
    csrf: afterRestart.csrf,
  });
  workerProc = startWorker();
  await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie: afterRestart.cookie });
    return page.payload.data.worker?.reachability === "online" ? page : null;
  });
  await sendPrompt(createdC.payload.data.id, afterRestart.cookie, afterRestart.csrf, "FIXTURE_ASK hold ctrl-c", "wait-ctrl-hold");
  const pendingC = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${createdC.payload.data.id}&state=pending`, { cookie: afterRestart.cookie });
    return list.payload.data.items?.[0] ?? null;
  });
  assert.ok(pendingC, "Ctrl+C session is waiting before shutdown");
  await sendPrompt(createdC.payload.data.id, afterRestart.cookie, afterRestart.csrf, "queued before ctrl-c", "wait-ctrl");
  const queuedC = await api(`/api/v1/sessions/${createdC.payload.data.id}/queue`, { cookie: afterRestart.cookie });
  assert.ok((queuedC.payload.data.pending ?? []).length >= 1, "follow-up is queued before Ctrl+C");
  workerProc.kill("SIGINT");
  workerProc = null;
  const offline = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie: afterRestart.cookie });
    return page.payload.data.worker?.reachability !== "online" ? page : null;
  }, 80, 250);
  assert.ok(offline, "Ctrl+C leaves the worker offline");
  const pendingJobs = await api(`/api/v1/sessions/${createdC.payload.data.id}/queue`, { cookie: afterRestart.cookie });
  const sessionC = await api(`/api/v1/sessions/${createdC.payload.data.id}`, { cookie: afterRestart.cookie });
  assert.ok((pendingJobs.payload.data.pending ?? []).length >= 1, "Ctrl+C retains pending jobs");
  assert.notEqual(sessionC.payload.data.state, "idle");
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
