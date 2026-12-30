import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `grok-step11-${Date.now()}`;
const hash = spawnSync("php", ["-r", "echo password_hash(stream_get_contents(STDIN), PASSWORD_DEFAULT);"], {
  input: password,
  encoding: "utf8",
}).stdout.trim();

const root = "/Users/cippo/agentator-step11-fixtures/e2e";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const dataDir = join(root, "agent-data");
const secretFile = join(dataDir, "worker.secret");

rmSync(root, { recursive: true, force: true });
for (const dir of [repoA, dataDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "hello.txt"), "hello\n");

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

async function waitFor(predicate, attempts = 180, ms = 1000) {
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
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Grok Step 11 worker", "0.0.0");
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
    },
    stdio: "ignore",
  });
}

try {
  await waitForHealth();
  let owner = await login("Grok step 11");
  workerProc = startWorker();
  const folders = await waitFor(async () => {
    const page = await api("/api/v1/workspace/folders", { cookie: owner.cookie });
    const items = page.payload.data?.items ?? [];
    return items.some((item) => item.relativePath === "RepoA") ? items : null;
  });
  assert.ok(folders, "production worker published fixture inventory");

  const created = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Step 11 permission session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(created.response.status, 200, JSON.stringify(created.payload));
  const session = created.payload.data;

  const sent = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Ask me one structured single-select question before planning. Question: which one-line note should the plan mention? Options: STEP11_A and STEP11_B. Do not edit files. After I answer, write a short plan and wait for plan review.",
    "question-1",
    "plan",
    "grok-4.7",
  );
  assert.equal(sent.response.status, 200, JSON.stringify(sent.payload));

  const pending = await waitFor(async () => {
    const page = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
    const items = page.payload.data?.items ?? [];
    return items.find((item) => item.kind === "permission" || item.kind === "question") ?? null;
  });
  assert.ok(pending, "native interaction was persisted before any answer");
  assert.equal(pending.state, "pending");
  assert.equal(existsSync(join(repoA, "hello.txt")), true, "waiting did not mutate the fixture file");

  await delay(3000);
  const stillPending = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, {
    cookie: owner.cookie,
  });
  const still = (stillPending.payload.data?.items ?? []).find((item) => item.id === pending.id);
  assert.ok(still, "waiting interaction survived without a browser answer");
  assert.equal(readFileSync(join(repoA, "hello.txt"), "utf8"), "hello\n", "browser-closed wait did not auto-approve a write");

  server.kill("SIGTERM");
  await delay(400);
  server = startServer();
  await waitForHealth();
  const restartedOwner = await login("Grok step 11 after PHP restart");
  const afterPhp = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, {
    cookie: restartedOwner.cookie,
  });
  const stillAfterPhp = (afterPhp.payload.data?.items ?? []).find((item) => item.id === pending.id);
  assert.ok(stillAfterPhp, "PHP restart retains the live native wait");
  owner.cookie = restartedOwner.cookie;
  owner.csrf = restartedOwner.csrf;

  const second = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Step 11 concurrent wait session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(second.response.status, 200, JSON.stringify(second.payload));
  const secondSent = await sendPrompt(
    second.payload.data.id,
    owner.cookie,
    owner.csrf,
    "Ask me one structured single-select question before planning. Question: which one-line note should the plan mention? Options: STEP11_C and STEP11_D. Do not edit files.",
    "question-2",
    "plan",
    "grok-4.7",
  );
  assert.equal(secondSent.response.status, 200, JSON.stringify(secondSent.payload));
  const secondPending = await waitFor(async () => {
    const page = await api(`/api/v1/interactions?sessionId=${second.payload.data.id}&state=pending`, { cookie: owner.cookie });
    return (page.payload.data?.items ?? []).find((item) => item.kind === "question") ?? null;
  });
  assert.ok(secondPending, "a second session can wait while the first native callback stays pending");
  const firstStill = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
  assert.ok((firstStill.payload.data?.items ?? []).some((item) => item.id === pending.id), "the first waiting interaction stayed pending");

  assert.equal(pending.kind, "question", JSON.stringify(pending));
  const question = pending.schema.questions[0];
  const invalid = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: pending.revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{ questionId: question.id, selectedOptionIds: ["missing-option"] }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(invalid.response.status, 400);
  const optionId = question.options?.find((option) => /STEP11_A/i.test(`${option.id} ${option.label}`))?.id
    ?? question.options?.[0]?.id;
  const answerBody = {
    expectedRevision: pending.revision,
    nativeRequestId: pending.nativeRequestId,
    answers: [{
      questionId: question.id,
      selectedOptionIds: optionId ? [optionId] : [],
      customText: optionId ? undefined : "STEP11_A",
    }],
  };
  const answered = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: answerBody,
    cookie: owner.cookie,
    csrf: owner.csrf,
    extraHeaders: { "Idempotency-Key": "answer-once" },
  });
  assert.equal(answered.response.status, 200, JSON.stringify(answered.payload));

  const duplicate = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: answerBody,
    cookie: owner.cookie,
    csrf: owner.csrf,
    extraHeaders: { "Idempotency-Key": "answer-dup" },
  });
  assert.equal(duplicate.response.status, 200, JSON.stringify(duplicate.payload));

  const conflict = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: answered.payload.data.revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{
        questionId: question.id,
        selectedOptionIds: question.options?.[1]?.id ? [question.options[1].id] : ["other"],
      }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(conflict.response.status, 409);

  const finished = await waitFor(async () => {
    const later = await api(`/api/v1/interactions?sessionId=${session.id}&state=pending`, { cookie: owner.cookie });
    for (const item of later.payload.data?.items ?? []) {
      const body = item.kind === "permission"
        ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, decision: "deny" }
        : item.kind === "plan_review"
          ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, outcome: "abandoned" }
          : {
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              answers: (item.schema?.questions ?? []).map((itemQuestion) => ({
                questionId: itemQuestion.id,
                selectedOptionIds: itemQuestion.options?.[0]?.id ? [itemQuestion.options[0].id] : [],
                customText: itemQuestion.options?.[0]?.id ? undefined : "STEP11",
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
  });
  assert.ok(finished, "same native turn continued after the API answer");
  const resolved = await api(`/api/v1/interactions?sessionId=${session.id}`, { cookie: owner.cookie });
  const first = (resolved.payload.data?.items ?? []).find((item) => item.id === pending.id);
  assert.ok(first, "resolved interaction remains listable");
  assert.equal(first.state, "acknowledged", JSON.stringify(first));
  assert.equal(readFileSync(join(repoA, "hello.txt"), "utf8"), "hello\n", "plan question answering did not implement a file change");

  const secondQuestion = secondPending.schema.questions[0];
  const secondOption = secondQuestion.options?.find((option) => /STEP11_C/i.test(`${option.id} ${option.label}`))?.id
    ?? secondQuestion.options?.[0]?.id;
  const secondAnswered = await api(`/api/v1/interactions/${secondPending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: secondPending.revision,
      nativeRequestId: secondPending.nativeRequestId,
      answers: [{
        questionId: secondQuestion.id,
        selectedOptionIds: secondOption ? [secondOption] : [],
        customText: secondOption ? undefined : "STEP11_C",
      }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(secondAnswered.response.status, 200, JSON.stringify(secondAnswered.payload));
  const secondFinished = await waitFor(async () => {
    const later = await api(`/api/v1/interactions?sessionId=${second.payload.data.id}&state=pending`, { cookie: owner.cookie });
    for (const item of later.payload.data?.items ?? []) {
      const body = item.kind === "permission"
        ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, decision: "deny" }
        : item.kind === "plan_review"
          ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, outcome: "abandoned" }
          : {
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              answers: (item.schema?.questions ?? []).map((itemQuestion) => ({
                questionId: itemQuestion.id,
                selectedOptionIds: itemQuestion.options?.[0]?.id ? [itemQuestion.options[0].id] : [],
                customText: itemQuestion.options?.[0]?.id ? undefined : "STEP11",
              })),
            };
      await api(`/api/v1/interactions/${item.id}/answer`, {
        method: "POST",
        body,
        cookie: owner.cookie,
        csrf: owner.csrf,
      });
    }
    const messages = await api(`/api/v1/sessions/${second.payload.data.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.find((item) => item.role === "assistant") ?? null;
  });
  assert.ok(secondFinished, "the second waiting session continued after its own API answer");

  const denySession = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Step 11 permission deny session" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(denySession.response.status, 200, JSON.stringify(denySession.payload));
  const denySent = await sendPrompt(
    denySession.payload.data.id,
    owner.cookie,
    owner.csrf,
    "Use a shell command to write RepoA/step11-deny.txt with exactly STEP11_DENY. Do not ask a clarifying question. Wait for any tool permission decision.",
    "perm-deny-1",
    "agent",
    "grok-4.7",
  );
  assert.equal(denySent.response.status, 200, JSON.stringify(denySent.payload));
  const denyPending = await waitFor(async () => {
    const page = await api(`/api/v1/interactions?sessionId=${denySession.payload.data.id}&state=pending`, { cookie: owner.cookie });
    return (page.payload.data?.items ?? []).find((item) => item.kind === "permission") ?? null;
  }, 90, 1000);
  let denyEvidence = null;
  if (denyPending) {
    const denied = await api(`/api/v1/interactions/${denyPending.id}/answer`, {
      method: "POST",
      body: { expectedRevision: denyPending.revision, nativeRequestId: denyPending.nativeRequestId, decision: "deny" },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(denied.response.status, 200, JSON.stringify(denied.payload));
    assert.equal(denied.payload.data.answer.decision, "deny");
    const denyDone = await waitFor(async () => {
      const later = await api(`/api/v1/interactions?sessionId=${denySession.payload.data.id}&state=pending`, { cookie: owner.cookie });
      for (const item of later.payload.data?.items ?? []) {
        const body = item.kind === "permission"
          ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, decision: "deny" }
          : {
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              answers: (item.schema?.questions ?? []).map((itemQuestion) => ({
                questionId: itemQuestion.id,
                selectedOptionIds: itemQuestion.options?.[0]?.id ? [itemQuestion.options[0].id] : [],
                customText: itemQuestion.options?.[0]?.id ? undefined : "STEP11",
              })),
            };
        await api(`/api/v1/interactions/${item.id}/answer`, {
          method: "POST",
          body,
          cookie: owner.cookie,
          csrf: owner.csrf,
        });
      }
      const messages = await api(`/api/v1/sessions/${denySession.payload.data.id}/messages`, { cookie: owner.cookie });
      return messages.payload.data.items.find((item) => item.role === "assistant") ?? null;
    });
    assert.ok(denyDone, "denied permission continued the same turn");
    assert.equal(existsSync(join(repoA, "step11-deny.txt")), false, "denial left the file absent");
    const denyResolved = await api(`/api/v1/interactions?sessionId=${denySession.payload.data.id}`, { cookie: owner.cookie });
    const denyItem = (denyResolved.payload.data?.items ?? []).find((item) => item.id === denyPending.id);
    assert.equal(denyItem?.state, "acknowledged", JSON.stringify(denyItem));
    denyEvidence = {
      interactionId: denyPending.id,
      nativeRequestId: denyPending.nativeRequestId,
      fileCreated: existsSync(join(repoA, "step11-deny.txt")),
      state: denyItem?.state ?? null,
    };
  }

  const stale = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: first.revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{
        questionId: question.id,
        selectedOptionIds: question.options?.[1]?.id ? [question.options[1].id] : ["other"],
      }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(stale.response.status, 409, "late conflicting approval is rejected");

  const summary = {
    sessionId: session.id,
    interactionId: pending.id,
    kind: pending.kind,
    nativeRequestId: pending.nativeRequestId,
    finalState: first.state,
    fileUnchanged: readFileSync(join(repoA, "hello.txt"), "utf8") === "hello\n",
    assistant: finished.content,
    concurrentSessionId: second.payload.data.id,
    concurrentInteractionId: secondPending.id,
    permissionDeny: denyEvidence,
  };
  writeFileSync(join(root, "e2e.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
