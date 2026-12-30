import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `turns-e2e-${Date.now()}`;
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

async function waitFor(predicate, attempts = 50, ms = 250) {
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

const workspace = mkdtempSync(join(tmpdir(), "agentator-turns-ws-"));
const dataDir = mkdtempSync(join(tmpdir(), "agentator-turns-data-"));
mkdirSync(join(workspace, "RepoA"));
writeFileSync(join(workspace, "RepoA", "README.md"), "fixture\n");
const secretFile = join(dataDir, "worker.secret");

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Turns E2E worker", "0.0.0");
echo json_encode($enrolled);
`], { cwd: repo, encoding: "utf8" });
assert.equal(enrolled.status, 0, enrolled.stderr);
const worker = JSON.parse(enrolled.stdout);
writeFileSync(secretFile, worker.secret + "\n", { mode: 0o600 });

let server = startServer();
let workerProc = null;

function startWorker(extra = {}) {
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
      FIXTURE_DELAY_MS: "700",
      ...extra,
    },
    stdio: "ignore",
  });
}

try {
  await waitForHealth();
  const owner = await login("Turns e2e");
  const other = await login("Turns e2e tab");

  workerProc = startWorker();
  const online = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie: owner.cookie });
    return page.payload.data.worker?.reachability === "online" ? page : null;
  });
  assert.ok(online, "fixture worker advertised itself before offline queueing");
  workerProc.kill("SIGINT");
  workerProc = null;
  const offlineReady = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie: owner.cookie });
    return page.payload.data.worker?.reachability !== "online" ? page : null;
  }, 80, 250);
  assert.ok(offlineReady, "fixture worker went offline before the queued send");

  const createdA = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Serial session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const createdB = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Parallel session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(createdA.response.status, 200, JSON.stringify(createdA.payload));
  assert.equal(createdB.response.status, 200, JSON.stringify(createdB.payload));
  const sessionA = createdA.payload.data;
  const sessionB = createdB.payload.data;

  const offlineSend = await api(`/api/v1/sessions/${sessionA.id}/messages`, {
    method: "POST",
    body: {
      text: "queued while offline",
      selection: { kind: "native", mode: "agent" },
      model: { id: "fixture", speed: "standard" },
      attachmentIds: [],
      clientMessageId: "offline-1",
      expectedSessionRevision: sessionA.revision,
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(offlineSend.response.status, 200);
  const offlineQueue = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: owner.cookie });
  assert.equal(offlineQueue.payload.data.pending.length, 1);
  const offlineWorkspace = await api("/api/v1/workspace", { cookie: owner.cookie });
  assert.notEqual(offlineWorkspace.payload.data.worker.reachability, "online");

  workerProc = startWorker();
  const firstDone = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("queued while offline"));
  }, 80, 150);
  assert.ok(firstDone, "offline queued prompt ran after the fixture worker started");

  for (const [index, text] of ["serial-two", "serial-three"].entries()) {
    const sent = await sendPrompt(sessionA.id, owner.cookie, owner.csrf, text, `serial-${index + 2}`);
    assert.equal(sent.response.status, 200, JSON.stringify(sent.payload));
    const done = await waitFor(async () => {
      const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
      return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes(text));
    });
    assert.ok(done, `${text} completed`);
    await waitFor(async () => {
      const session = await api(`/api/v1/sessions/${sessionA.id}`, { cookie: owner.cookie });
      return session.payload.data.state === "idle" || session.payload.data.state === "failed";
    }, 40, 150);
  }
  const serialMessages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
  const ownerTexts = serialMessages.payload.data.items.filter((item) => item.role === "owner").map((item) => item.content);
  assert.deepEqual(ownerTexts, ["queued while offline", "serial-two", "serial-three"]);
  const sequences = serialMessages.payload.data.items.map((item) => item.sequence);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b));
  const journalFiles = readdirSync(join(dataDir, "turns")).filter((name) => name.endsWith(".json"));
  assert.ok(journalFiles.length >= 3, "fixture journal receipts exist for the serial turns");
  assert.equal(existsSync(join(dataDir, "turns", journalFiles[0])), true);
  const encoded = JSON.stringify(serialMessages.payload.data);
  assert.equal(encoded.includes("\"thinking\""), false);
  assert.equal(encoded.includes("\"toolLog\""), false);
  assert.equal(encoded.includes("\"diff\""), false);

  const revision = await currentRevision(sessionA.id, owner.cookie);
  const dupBody = {
    text: "duplicate-safe",
    selection: { kind: "native", mode: "agent" },
    model: { id: "fixture", speed: "standard" },
    attachmentIds: [],
    clientMessageId: "dup-1",
    expectedSessionRevision: revision,
  };
  const firstDup = await api(`/api/v1/sessions/${sessionA.id}/messages`, {
    method: "POST",
    body: dupBody,
    cookie: owner.cookie,
    csrf: owner.csrf,
    extraHeaders: { "Idempotency-Key": "dup-key-1" },
  });
  const secondDup = await api(`/api/v1/sessions/${sessionA.id}/messages`, {
    method: "POST",
    body: dupBody,
    cookie: owner.cookie,
    csrf: owner.csrf,
    extraHeaders: { "Idempotency-Key": "dup-key-1" },
  });
  assert.equal(firstDup.payload.data.turn.id, secondDup.payload.data.turn.id);
  const follow = await sendPrompt(sessionA.id, owner.cookie, owner.csrf, "follow-up", "follow-1");
  assert.equal(follow.response.status, 200);
  const busyQueue = await waitFor(async () => {
    const queue = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: owner.cookie });
    if (queue.payload.data.active && queue.payload.data.pending.some((item) => item.prompt === "follow-up")) {
      return queue.payload.data;
    }
    return null;
  }, 80, 150);
  assert.ok(busyQueue, "follow-up stayed queued behind the active turn");

  const cancelUnsent = await api(`/api/v1/sessions/${sessionA.id}/cancel`, {
    method: "POST",
    body: {
      expectedSessionRevision: (await api(`/api/v1/sessions/${sessionA.id}`, { cookie: owner.cookie })).payload.data.revision,
      cancelUnsent: true,
      cancelActive: false,
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(cancelUnsent.response.status, 200);
  await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("duplicate-safe"));
  });
  const afterCancel = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
  assert.equal(afterCancel.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("follow-up")), false);

  const parallelA = await sendPrompt(sessionA.id, owner.cookie, owner.csrf, "parallel-a", "par-a");
  const parallelB = await sendPrompt(sessionB.id, owner.cookie, owner.csrf, "parallel-b", "par-b");
  assert.equal(parallelA.response.status, 200, JSON.stringify(parallelA.payload));
  assert.equal(parallelB.response.status, 200, JSON.stringify(parallelB.payload));
  const overlapped = await waitFor(async () => {
    const queueA = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: owner.cookie });
    const queueB = await api(`/api/v1/sessions/${sessionB.id}/queue`, { cookie: owner.cookie });
    if (queueA.payload.data.active && queueB.payload.data.active) return true;
    const sessionStateA = await api(`/api/v1/sessions/${sessionA.id}`, { cookie: owner.cookie });
    const sessionStateB = await api(`/api/v1/sessions/${sessionB.id}`, { cookie: owner.cookie });
    return sessionStateA.payload.data.state === "running" && sessionStateB.payload.data.state === "running";
  }, 80, 150);
  assert.ok(overlapped, "two sessions progressed concurrently");
  const parallelDone = await waitFor(async () => {
    const a = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
    const b = await api(`/api/v1/sessions/${sessionB.id}/messages`, { cookie: owner.cookie });
    return a.payload.data.items.some((item) => String(item.content).includes("parallel-a"))
      && b.payload.data.items.some((item) => String(item.content).includes("parallel-b"));
  }, 80, 150);
  assert.ok(parallelDone, "both concurrent sessions finished");

  workerProc.kill("SIGINT");
  await new Promise((resolve) => workerProc.on("exit", resolve));
  workerProc = startWorker({ FIXTURE_DELAY_MS: "4000" });
  const cancelActiveSend = await sendPrompt(sessionA.id, owner.cookie, owner.csrf, "cancel-active", "cancel-active-1");
  assert.equal(cancelActiveSend.response.status, 200, JSON.stringify(cancelActiveSend.payload));
  const runningTurn = await waitFor(async () => {
    const queue = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: owner.cookie });
    return queue.payload.data.active && queue.payload.data.active.status === "running" ? queue.payload.data.active : null;
  }, 80, 150);
  assert.ok(runningTurn, "fixture turn reached running before cancel");
  const cancelActive = await api(`/api/v1/sessions/${sessionA.id}/cancel`, {
    method: "POST",
    body: {
      expectedSessionRevision: (await api(`/api/v1/sessions/${sessionA.id}`, { cookie: owner.cookie })).payload.data.revision,
      cancelUnsent: false,
      cancelActive: true,
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(cancelActive.response.status, 200, JSON.stringify(cancelActive.payload));
  const cancelledTurn = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.some((item) => item.role === "owner" && item.content === "cancel-active" && item.finalStatus === "cancelled");
  }, 80, 150);
  assert.ok(cancelledTurn, "active fixture turn cancelled without rolling back earlier completed work");
  const afterActiveCancel = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
  assert.equal(afterActiveCancel.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("cancel-active")), false);

  const tabA = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: owner.cookie });
  const tabB = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: other.cookie });
  assert.deepEqual(
    tabA.payload.data.items.map((item) => item.sequence),
    tabB.payload.data.items.map((item) => item.sequence),
  );

  workerProc.kill("SIGINT");
  await new Promise((resolve) => workerProc.on("exit", resolve));
  workerProc = null;
  const queuedAfterStop = await sendPrompt(sessionA.id, owner.cookie, owner.csrf, "queued-after-stop", "queued-after-stop-1");
  assert.equal(queuedAfterStop.response.status, 200, JSON.stringify(queuedAfterStop.payload));
  const pendingAfterStop = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: owner.cookie });
  assert.equal(pendingAfterStop.payload.data.pending.some((item) => item.prompt === "queued-after-stop"), true);

  const logout = await api("/api/v1/auth/logout", {
    method: "POST",
    body: {},
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(logout.response.status, 200);
  const afterLogout = await login("Turns e2e again");
  const durable = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: afterLogout.cookie });
  assert.ok(durable.payload.data.items.length >= 6, "auth expiry/logout did not drop the transcript");
  const durableQueue = await api(`/api/v1/sessions/${sessionA.id}/queue`, { cookie: afterLogout.cookie });
  assert.equal(durableQueue.payload.data.pending.some((item) => item.prompt === "queued-after-stop"), true, "auth expiry did not drop the queue");

  const closed = await api(`/api/v1/sessions/${sessionB.id}/messages`, { cookie: afterLogout.cookie });
  assert.ok(closed.payload.data.items.some((item) => String(item.content).includes("parallel-b")), "browser close/worker stop kept the transcript");

  workerProc = startWorker();
  const resumedQueued = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: afterLogout.cookie });
    return messages.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("queued-after-stop"));
  }, 80, 150);
  assert.ok(resumedQueued, "queued work survived auth expiry and ran after worker restart");
  const restarted = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: afterLogout.cookie });
  const assistantCount = restarted.payload.data.items.filter((item) => item.role === "assistant").length;
  await delay(800);
  const restartedAgain = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: afterLogout.cookie });
  assert.equal(restartedAgain.payload.data.items.filter((item) => item.role === "assistant").length, assistantCount);

  const failSend = await sendPrompt(sessionA.id, afterLogout.cookie, afterLogout.csrf, "FIXTURE_FAIL", "fail-1");
  assert.equal(failSend.response.status, 200, JSON.stringify(failSend.payload));
  const failedTurn = await waitFor(async () => {
    const messages = await api(`/api/v1/sessions/${sessionA.id}/messages`, { cookie: afterLogout.cookie });
    return messages.payload.data.items.find((item) => item.role === "assistant" && String(item.content).includes("fixture_failed")) ?? null;
  }, 80, 150);
  assert.ok(failedTurn, "scripted fixture failure records a compact terminal error");
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
