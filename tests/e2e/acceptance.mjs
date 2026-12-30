import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `acceptance-e2e-${Date.now()}`;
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
  for (let attempt = 0; attempt < 40; attempt += 1) {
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

async function waitFor(predicate, attempts = 80, ms = 250) {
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

async function allMessages(sessionId, cookie) {
  const items = [];
  let after = 0;
  for (let page = 0; page < 8; page += 1) {
    const listed = await api(`/api/v1/sessions/${sessionId}/messages?limit=50&after=${after}`, { cookie });
    items.push(...(listed.payload.data.items ?? []));
    if (!listed.payload.data.nextCursor) break;
    after = Number(listed.payload.data.nextCursor);
  }
  return items;
}

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Agentator",
      GIT_AUTHOR_EMAIL: "agentator@example.invalid",
      GIT_COMMITTER_NAME: "Agentator",
      GIT_COMMITTER_EMAIL: "agentator@example.invalid",
    },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "git failed");
  }
  return (result.stdout || "").trim();
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "step26"]);
  git(dir, ["config", "user.name", "Agentator"]);
  git(dir, ["config", "user.email", "agentator@example.invalid"]);
  writeFileSync(join(dir, "README.md"), "init\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "init"]);
}

const workspace = mkdtempSync(join(tmpdir(), "agentator-accept-ws-"));
const dataDir = mkdtempSync(join(tmpdir(), "agentator-accept-data-"));
initRepo(join(workspace, "RepoA"));
mkdirSync(join(workspace, "RepoB"));
writeFileSync(join(workspace, "RepoB", "README.md"), "fixture\n");
const secretFile = join(dataDir, "worker.secret");

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Acceptance E2E worker", "0.0.0");
echo json_encode($enrolled);
`], { cwd: repo, encoding: "utf8" });
assert.equal(enrolled.status, 0, enrolled.stderr);
const worker = JSON.parse(enrolled.stdout);
writeFileSync(secretFile, worker.secret + "\n", { mode: 0o600 });

let server = startServer();
let workerProc = null;
let workerLog = "";
const createdWorkflows = [];

function startWorker(extra = {}) {
  workerLog = "";
  const child = spawn("node", ["apps/worker/dist/cli.js", "start"], {
    cwd: repo,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: "http://127.0.0.1:18200",
      WORKER_ID: worker.installationId,
      WORKER_SECRET_REF: `file:${secretFile}`,
      WORKSPACE_ROOT: workspace,
      MAX_CONCURRENT_SESSIONS: extra.MAX_CONCURRENT_SESSIONS ?? "2",
      POLL_INTERVAL_MS: extra.POLL_INTERVAL_MS ?? "300",
      GROK_ADAPTER: "fixture",
      AGENT_DATA_DIR: extra.AGENT_DATA_DIR ?? dataDir,
      FIXTURE_ADAPTER: "1",
      FIXTURE_DELAY_MS: extra.FIXTURE_DELAY_MS ?? "30",
      ...(extra.FIXTURE_CRASH_AT ? { FIXTURE_CRASH_AT: extra.FIXTURE_CRASH_AT } : {}),
    },
    stdio: extra.stdio ?? ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => {
    workerLog += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    workerLog += String(chunk);
  });
  child.on("exit", (code, signal) => {
    workerLog += `\nworker exit code=${code} signal=${signal}\n`;
  });
  return child;
}

async function waitOnline(cookie) {
  const online = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie });
    return page.payload.data.worker?.reachability === "online" ? page : null;
  }, 80, 250);
  assert.ok(online, "fixture worker is online");
  return online;
}

async function waitOffline(cookie) {
  const offline = await waitFor(async () => {
    const page = await api("/api/v1/workspace", { cookie });
    return page.payload.data.worker?.reachability !== "online" ? page : null;
  }, 80, 250);
  assert.ok(offline, "fixture worker went offline");
  return offline;
}

async function stopWorker(cookie, signal = "SIGINT") {
  if (!workerProc) return;
  const dying = workerProc;
  dying.kill(signal);
  workerProc = null;
  await Promise.race([
    new Promise((resolve) => dying.once("exit", resolve)),
    delay(4000),
  ]);
  if (dying.exitCode === null) dying.kill("SIGKILL");
  await waitOffline(cookie);
}

async function publishWorkflow(owner, name, blocks) {
  const created = await api("/api/v1/workflows", {
    method: "POST",
    body: {
      name,
      draft: { schemaVersion: 1, name, inputs: [], blocks },
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(created.response.status, 200, JSON.stringify(created.payload));
  if ((created.payload.data.currentVersion ?? 0) > 0) {
    createdWorkflows.push(created.payload.data);
    return created.payload.data;
  }
  const published = await api(`/api/v1/workflows/${created.payload.data.id}`, {
    method: "PATCH",
    body: { expectedRevision: created.payload.data.revision, publish: true },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(published.response.status, 200, JSON.stringify(published.payload));
  createdWorkflows.push(published.payload.data);
  return published.payload.data;
}

async function startWorkflow(owner, sessionId, definition, text, clientMessageId) {
  const revision = await currentRevision(sessionId, owner.cookie);
  return api(`/api/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    body: {
      text,
      selection: {
        kind: "workflow",
        definitionId: definition.id,
        version: definition.currentVersion,
        inputs: [],
      },
      model: { id: "fixture", speed: "standard" },
      attachmentIds: [],
      clientMessageId,
      expectedSessionRevision: revision,
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
}

async function sendNative(owner, sessionId, text, clientMessageId) {
  const revision = await currentRevision(sessionId, owner.cookie);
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
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
}

try {
  await waitForHealth();
  let owner = await login("Acceptance e2e");
  workerProc = startWorker();
  await waitOnline(owner.cookie);

  const folders = await waitFor(async () => {
    const listed = await api("/api/v1/workspace/folders?limit=50", { cookie: owner.cookie });
    const items = listed.payload.data.items ?? [];
    return items.some((item) => item.relativePath === "RepoA") && items.some((item) => item.relativePath === "RepoB")
      ? items
      : null;
  });
  assert.ok(folders, "fixture inventory published RepoA and RepoB");
  const folderA = folders.find((item) => item.relativePath === "RepoA");
  const folderB = folders.find((item) => item.relativePath === "RepoB");

  const custom = await publishWorkflow(owner, `ACC26 e2e custom ${Date.now()}`, [
    { id: "p1", type: "prompt", label: "Custom", template: "Custom {{userPrompt}}", nativeMode: "agent" },
  ]);
  const customFresh = await api(`/api/v1/workflows/${custom.id}`, { cookie: owner.cookie });
  const customV2 = await api(`/api/v1/workflows/${custom.id}`, {
    method: "PATCH",
    body: {
      expectedRevision: customFresh.payload.data.revision,
      publish: true,
      draft: {
        schemaVersion: 1,
        name: custom.name,
        inputs: [],
        blocks: [{ id: "p1", type: "prompt", label: "Custom", template: "Custom v2 {{userPrompt}}", nativeMode: "agent" }],
      },
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(customV2.response.status, 200, JSON.stringify(customV2.payload));
  assert.equal(customV2.payload.data.currentVersion, 2, "A13 custom workflow is independently versioned");
  custom.currentVersion = 2;
  const listed = await api(`/api/v1/workflows?q=${encodeURIComponent(custom.name)}`, { cookie: owner.cookie });
  assert.ok((listed.payload.data.items ?? []).some((item) => item.id === custom.id), "A13 custom workflow appears in the composer list");

  const serialBlocks = [];
  for (let i = 1; i <= 51; i += 1) {
    const label = String(i).padStart(2, "0");
    serialBlocks.push({
      id: `p${label}`,
      type: "prompt",
      label: `Turn ${label}`,
      template: i === 3 ? `STEP26-${label} FIXTURE_ASK {{userPrompt}}` : `STEP26-${label} {{userPrompt}}`,
      nativeMode: "agent",
    });
  }
  const longDef = await publishWorkflow(owner, `ACC26 e2e long ${Date.now()}`, serialBlocks);
  const longSessionRes = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Acceptance long run" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(longSessionRes.response.status, 200, JSON.stringify(longSessionRes.payload));
  const longSession = longSessionRes.payload.data;
  const started = await startWorkflow(owner, longSession.id, longDef, "long run", "acc-long-1");
  assert.equal(started.response.status, 200, JSON.stringify(started.payload));
  const runId = started.payload.data.run.id;

  const pending = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${longSession.id}&state=pending`, { cookie: owner.cookie });
    return list.payload.data.items?.[0] ?? null;
  }, 160, 250);
  assert.ok(pending, "third turn blocks on a required user response");
  const waitingSession = await api(`/api/v1/sessions/${longSession.id}`, { cookie: owner.cookie });
  assert.equal(waitingSession.payload.data.state, "awaiting_answer");
  const waitingRun = await api(`/api/v1/workflow-runs/${runId}`, { cookie: owner.cookie });
  assert.equal(waitingRun.payload.data.status, "waiting_interaction");
  const waitingQueue = await api(`/api/v1/sessions/${longSession.id}/queue`, { cookie: owner.cookie });
  assert.equal(waitingQueue.payload.data.active?.status, "waiting_interaction", "turn projection is waiting_interaction during the third-turn wait");
  const inbox = await api("/api/v1/inbox?limit=100", { cookie: owner.cookie });
  assert.ok((inbox.payload.data.items ?? []).some((item) => item.sessionId === longSession.id && item.kind === "question"), "inbox shows the pending request");
  const notes = await api("/api/v1/notifications?limit=100", { cookie: owner.cookie });
  assert.ok((notes.payload.data.items ?? []).some((item) => item.sessionId === longSession.id), "notification record exists for the blocked interaction");

  await api("/api/v1/auth/logout", { method: "POST", body: {}, cookie: owner.cookie, csrf: owner.csrf });
  const expired = await api(`/api/v1/sessions/${longSession.id}`, { cookie: owner.cookie });
  assert.equal(expired.response.status, 401, "login expiry does not keep the old cookie valid");
  owner = await login("Acceptance e2e after expiry");
  const retained = await api(`/api/v1/interactions?sessionId=${longSession.id}&state=pending`, { cookie: owner.cookie });
  assert.equal(retained.payload.data.items.length, 1, "auth expiry leaves the waiting interaction pending");

  server.kill("SIGTERM");
  await delay(400);
  server = startServer();
  await waitForHealth();
  owner = await login("Acceptance e2e after PHP restart");
  await waitOnline(owner.cookie);
  const afterRestart = await api(`/api/v1/interactions?sessionId=${longSession.id}&state=pending`, { cookie: owner.cookie });
  assert.equal(afterRestart.payload.data.items.length, 1, "PHP restart retains the pending third-turn interaction");
  const answered = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: afterRestart.payload.data.items[0].revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(answered.response.status, 200, JSON.stringify(answered.payload));
  const duplicate = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: answered.payload.data.revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(duplicate.response.status, 200, "duplicate identical answer returns the existing receipt");
  const conflict = await api(`/api/v1/interactions/${pending.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: duplicate.payload.data.revision,
      nativeRequestId: pending.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["no"] }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(conflict.response.status, 409, "conflicting later answer is rejected");

  const midRun = await waitFor(async () => {
    const items = await allMessages(longSession.id, owner.cookie);
    return items.some((item) => item.origin === "workflow" && String(item.content).includes("STEP26-10")) ? items : null;
  }, 200, 250);
  assert.ok(midRun, "long run continues past the answered wait");
  server.kill("SIGTERM");
  await delay(400);
  server = startServer();
  await waitForHealth();
  owner = await login("Acceptance e2e after PHP restart during run");
  await waitOnline(owner.cookie);
  const midSession = await api(`/api/v1/sessions/${longSession.id}`, { cookie: owner.cookie });
  assert.ok(["queued", "running", "awaiting_answer"].includes(midSession.payload.data.state), "PHP restart during the run leaves a visible session state");

  const completed = await waitFor(async () => {
    const run = await api(`/api/v1/workflow-runs/${runId}`, { cookie: owner.cookie });
    return run.payload.data.status === "completed" ? run : null;
  }, 480, 250);
  if (!completed) {
    const run = await api(`/api/v1/workflow-runs/${runId}`, { cookie: owner.cookie });
    const session = await api(`/api/v1/sessions/${longSession.id}`, { cookie: owner.cookie });
    const workspace = await api("/api/v1/workspace", { cookie: owner.cookie });
    throw new Error(`long run did not complete: run=${run.payload.data.status} session=${session.payload.data.state} worker=${workspace.payload.data.worker?.reachability} counts=${JSON.stringify(run.payload.data.counts)}`);
  }
  const messages = await allMessages(longSession.id, owner.cookie);
  const workflowTexts = messages.filter((item) => item.origin === "workflow").map((item) => item.content);
  assert.equal(workflowTexts.length, 51, "long run produced exactly 51 workflow messages");
  for (let i = 1; i <= 51; i += 1) {
    assert.match(workflowTexts[i - 1], new RegExp(`STEP26-${String(i).padStart(2, "0")}`));
  }
  const assistant = messages.filter((item) => item.role === "assistant");
  assert.equal(assistant.length, 51, "long run produced exactly 51 assistant messages");
  const nativeHidden = messages.filter((item) => item.origin === "manual" && item.role === "owner");
  assert.equal(nativeHidden.length, 1, "long run kept the original owner message and no hidden extra owner turns");
  const doneNotes = await api("/api/v1/notifications?limit=100", { cookie: owner.cookie });
  assert.ok((doneNotes.payload.data.items ?? []).some((item) => item.sessionId === longSession.id), "completion notification record exists");
  const doneInbox = await api("/api/v1/inbox?limit=100", { cookie: owner.cookie });
  assert.ok((doneInbox.payload.data.items ?? []).some((item) => item.sessionId === longSession.id && item.kind === "completion"), "inbox lists the completed long-run session");
  const doneRun = await api(`/api/v1/workflow-runs/${runId}`, { cookie: owner.cookie });
  assert.equal(doneRun.payload.data.progress?.completedPromptCount, 51, "completed run reports 51 succeeded prompts");
  const catchup = await api("/api/v1/changes?after=0", { cookie: owner.cookie });
  assert.equal(catchup.response.status, 200, "later client catch-up reads the change cursor");
  const liveWorker = await api("/api/v1/workspace", { cookie: owner.cookie });
  assert.equal(liveWorker.payload.data.worker?.reachability, "online", "completed run still shows a live worker heartbeat");

  const holdDef = await publishWorkflow(owner, `ACC26 e2e hold ${Date.now()}`, [
    { id: "h1", type: "prompt", label: "Hold", template: "Hold {{userPrompt}}", nativeMode: "agent" },
    { id: "h2", type: "prompt", label: "Next", template: "Next {{userPrompt}}", nativeMode: "agent" },
  ]);
  const holdSessionRes = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Acceptance hold" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const holdSession = holdSessionRes.payload.data;
  await startWorkflow(owner, holdSession.id, holdDef, "hold", "acc-hold-1");
  const follow = await sendNative(owner, holdSession.id, "queued behind workflow", "acc-behind-1");
  assert.equal(follow.response.status, 200, JSON.stringify(follow.payload));
  const queued = await api(`/api/v1/sessions/${holdSession.id}/queue`, { cookie: owner.cookie });
  assert.ok((queued.payload.data.pending ?? []).length >= 1, "manual follow-up stays queued behind the workflow");
  const holdDone = await waitFor(async () => {
    const items = await allMessages(holdSession.id, owner.cookie);
    return items.some((item) => item.role === "assistant" && String(item.content).includes("queued behind workflow"));
  }, 120, 250);
  assert.ok(holdDone, "queued manual follow-up is not lost");

  const projectA = await api("/api/v1/projects", {
    method: "POST",
    body: {
      name: `ACC26 RepoA ${Date.now()}`,
      primaryFolderId: folderA.id,
      roots: [{ folderId: folderA.id, access: "read_write", primary: true }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const projectB = await api("/api/v1/projects", {
    method: "POST",
    body: {
      name: `ACC26 RepoB ${Date.now()}`,
      primaryFolderId: folderB.id,
      roots: [{ folderId: folderB.id, access: "read_write", primary: true }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(projectA.response.status, 200, JSON.stringify(projectA.payload));
  assert.equal(projectB.response.status, 200, JSON.stringify(projectB.payload));

  await stopWorker(owner.cookie);
  workerProc = startWorker({ FIXTURE_DELAY_MS: "900", MAX_CONCURRENT_SESSIONS: "2" });
  await waitOnline(owner.cookie);

  const sessionIds = [];
  for (const [index, projectId] of [projectA.payload.data.id, projectB.payload.data.id, projectA.payload.data.id].entries()) {
    const created = await api("/api/v1/sessions", {
      method: "POST",
      body: { title: `Cap session ${index + 1}`, projectId },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(created.response.status, 200, JSON.stringify(created.payload));
    sessionIds.push(created.payload.data.id);
    const sent = await sendNative(owner, created.payload.data.id, `cap-${index + 1}`, `acc-cap-${index + 1}`);
    assert.equal(sent.response.status, 200, JSON.stringify(sent.payload));
  }
  const overlapped = await waitFor(async () => {
    const states = [];
    for (const id of sessionIds) {
      const session = await api(`/api/v1/sessions/${id}`, { cookie: owner.cookie });
      states.push(session.payload.data.state);
    }
    const running = states.filter((state) => state === "running" || state === "queued").length;
    return states.filter((state) => state === "running").length >= 2 ? states : null;
  }, 40, 150);
  assert.ok(overlapped, "two disjoint sessions run under the cap");
  const third = await api(`/api/v1/sessions/${sessionIds[2]}`, { cookie: owner.cookie });
  assert.equal(third.payload.data.state, "queued", "third ready session waits while the cap is full");
  const thirdQueue = await api(`/api/v1/sessions/${sessionIds[2]}/queue`, { cookie: owner.cookie });
  assert.ok((thirdQueue.payload.data.pending ?? []).length >= 1, "capped third session keeps its queued turn");
  const capDone = await waitFor(async () => {
    for (const id of sessionIds) {
      const items = await allMessages(id, owner.cookie);
      if (!items.some((item) => item.role === "assistant")) return null;
    }
    return true;
  }, 80, 250);
  assert.ok(capDone, "all three capped sessions eventually complete");
  for (const id of sessionIds) {
    const items = await allMessages(id, owner.cookie);
    assert.equal(items.filter((item) => item.role === "assistant").length, 1, "capped session has no duplicate assistant message");
  }

  await stopWorker(owner.cookie);
  workerProc = startWorker({ FIXTURE_DELAY_MS: "1200", MAX_CONCURRENT_SESSIONS: "2" });
  await waitOnline(owner.cookie);
  const overlapIds = [];
  for (const index of [1, 2]) {
    const created = await api("/api/v1/sessions", {
      method: "POST",
      body: { title: `Overlap session ${index}`, projectId: projectA.payload.data.id },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(created.response.status, 200, JSON.stringify(created.payload));
    overlapIds.push(created.payload.data.id);
    const sent = await sendNative(owner, created.payload.data.id, `overlap-${index}`, `acc-overlap-${index}`);
    assert.equal(sent.response.status, 200, JSON.stringify(sent.payload));
  }
  const serialized = await waitFor(async () => {
    const counts = [];
    for (const id of overlapIds) {
      const items = await allMessages(id, owner.cookie);
      counts.push(items.filter((item) => item.role === "assistant").length);
    }
    if (counts[0] + counts[1] === 1) return counts;
    if (counts[0] === 1 && counts[1] === 1) return null;
    return null;
  }, 40, 150);
  assert.ok(serialized, "overlapping writable roots serialize instead of finishing together");
  const overlapDone = await waitFor(async () => {
    for (const id of overlapIds) {
      const items = await allMessages(id, owner.cookie);
      if (items.filter((item) => item.role === "assistant").length !== 1) return null;
    }
    return true;
  }, 80, 250);
  assert.ok(overlapDone, "serialized overlapping sessions both complete once");

  await stopWorker(owner.cookie);
  const beforeDispatch = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Kill before dispatch" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, beforeDispatch.payload.data.id, "before-dispatch", "acc-before-1");
  const queuedBefore = await api(`/api/v1/sessions/${beforeDispatch.payload.data.id}/queue`, { cookie: owner.cookie });
  assert.ok((queuedBefore.payload.data.pending ?? []).length >= 1, "job stays queued while the worker is down");
  workerProc = startWorker();
  await waitOnline(owner.cookie);
  const beforeDone = await waitFor(async () => {
    const items = await allMessages(beforeDispatch.payload.data.id, owner.cookie);
    return items.filter((item) => item.role === "assistant").length === 1 ? items : null;
  });
  assert.ok(beforeDone, "queued job completes once after the worker starts");

  await stopWorker(owner.cookie);
  workerProc = startWorker({ FIXTURE_DELAY_MS: "1500" });
  await waitOnline(owner.cookie);
  const afterDispatch = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Kill after dispatch" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, afterDispatch.payload.data.id, "after-dispatch", "acc-after-1");
  const runningAfter = await waitFor(async () => {
    const session = await api(`/api/v1/sessions/${afterDispatch.payload.data.id}`, { cookie: owner.cookie });
    return session.payload.data.state === "running" ? session : null;
  });
  assert.ok(runningAfter, "turn is running before the worker kill");
  await stopWorker(owner.cookie, "SIGKILL");
  workerProc = startWorker({ FIXTURE_DELAY_MS: "40" });
  await waitOnline(owner.cookie);
  const afterKill = await waitFor(async () => {
    const session = await api(`/api/v1/sessions/${afterDispatch.payload.data.id}`, { cookie: owner.cookie });
    const items = await allMessages(afterDispatch.payload.data.id, owner.cookie);
    const assistants = items.filter((item) => item.role === "assistant");
    const queue = await api(`/api/v1/sessions/${afterDispatch.payload.data.id}/queue`, { cookie: owner.cookie });
    if (assistants.length > 1) return { duplicate: true, session, assistants, queue };
    if (assistants.length === 1) return { duplicate: false, session, assistants, queue };
    if (session.payload.data.state === "recovering" || (queue.payload.data.recovering ?? []).length > 0) {
      return { duplicate: false, session, assistants, queue };
    }
    return null;
  }, 120, 250);
  assert.ok(afterKill, "killed in-flight turn reaches a visible terminal or recovering state");
  assert.equal(afterKill.duplicate, false, "worker kill does not duplicate the assistant message");
  if (afterKill.assistants.length === 0) {
    assert.ok(
      afterKill.session.payload.data.state === "recovering" || (afterKill.queue.payload.data.recovering ?? []).length > 0,
      "ambiguous kill leaves recovering visible",
    );
    assert.ok((afterKill.queue.payload.data.recovering ?? []).length > 0 || afterKill.session.payload.data.recovery, "kill-after-dispatch keeps the original command recoverable");
  }

  const waitKill = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Kill while waiting" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, waitKill.payload.data.id, "FIXTURE_ASK kill-wait", "acc-wait-kill");
  const pendingKill = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${waitKill.payload.data.id}&state=pending`, { cookie: owner.cookie });
    return list.payload.data.items?.[0] ?? null;
  });
  assert.ok(pendingKill, "wait is pending before the worker kill");
  await stopWorker(owner.cookie, "SIGKILL");
  const stale = await waitFor(async () => {
    await api("/api/v1/workspace", { cookie: owner.cookie });
    const list = await api(`/api/v1/interactions?sessionId=${waitKill.payload.data.id}`, { cookie: owner.cookie });
    const item = list.payload.data.items?.[0];
    return item?.state === "stale" ? item : null;
  }, 160, 250);
  assert.ok(stale, "worker kill during wait marks the request stale");
  const staleAnswer = await api(`/api/v1/interactions/${pendingKill.id}/answer`, {
    method: "POST",
    body: {
      expectedRevision: pendingKill.revision,
      nativeRequestId: pendingKill.nativeRequestId,
      answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(staleAnswer.response.status, 409, "a stale request cannot receive a new approval");
  const staleInbox = await api("/api/v1/inbox?limit=100", { cookie: owner.cookie });
  assert.ok(
    (staleInbox.payload.data.items ?? []).some((item) => item.sessionId === waitKill.payload.data.id && ["blocked", "failed", "question"].includes(item.kind)),
    "inbox shows the blocked or failed wait after worker kill",
  );

  workerProc = startWorker();
  await waitOnline(owner.cookie);
  const waitNet = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Network wait" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, waitNet.payload.data.id, "FIXTURE_ASK net-wait", "acc-net-wait");
  const pendingNet = await waitFor(async () => {
    const list = await api(`/api/v1/interactions?sessionId=${waitNet.payload.data.id}&state=pending`, { cookie: owner.cookie });
    return list.payload.data.items?.[0] ?? null;
  });
  assert.ok(pendingNet, "wait is pending before the network interruption");
  server.kill("SIGTERM");
  await delay(800);
  server = startServer();
  await waitForHealth();
  owner = await login("Acceptance e2e after wait network loss");
  if (!workerProc || workerProc.exitCode !== null) {
    const staleNet = await waitFor(async () => {
      const list = await api(`/api/v1/interactions?sessionId=${waitNet.payload.data.id}`, { cookie: owner.cookie });
      return list.payload.data.items?.[0]?.state === "stale" ? list.payload.data.items[0] : null;
    }, 80, 250);
    assert.ok(staleNet, "worker death during a wait marks the request stale");
    const staleNetAnswer = await api(`/api/v1/interactions/${pendingNet.id}/answer`, {
      method: "POST",
      body: {
        expectedRevision: pendingNet.revision,
        nativeRequestId: pendingNet.nativeRequestId,
        answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(staleNetAnswer.response.status, 409, "a stale wait after network loss cannot receive a new approval");
    workerProc = startWorker();
    await waitOnline(owner.cookie);
  } else {
    await waitOnline(owner.cookie);
    const retainedNet = await api(`/api/v1/interactions?sessionId=${waitNet.payload.data.id}&state=pending`, { cookie: owner.cookie });
    assert.equal(retainedNet.payload.data.items.length, 1, "network interruption retains the waiting interaction");
    const answeredNet = await api(`/api/v1/interactions/${pendingNet.id}/answer`, {
      method: "POST",
      body: {
        expectedRevision: retainedNet.payload.data.items[0].revision,
        nativeRequestId: pendingNet.nativeRequestId,
        answers: [{ questionId: "fixture_note", selectedOptionIds: ["yes"] }],
      },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(answeredNet.response.status, 200, JSON.stringify(answeredNet.payload));
    const waitNetDone = await waitFor(async () => {
      const items = await allMessages(waitNet.payload.data.id, owner.cookie);
      return items.filter((item) => item.role === "assistant").length === 1 ? items : null;
    }, 120, 250);
    assert.ok(waitNetDone, "later answer continues the same wait after network restore");
  }

  const netSession = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Network interruption" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const netSend = await sendNative(owner, netSession.payload.data.id, "network-loss", "acc-net-1");
  assert.equal(netSend.response.status, 200, JSON.stringify(netSend.payload));
  server.kill("SIGTERM");
  await delay(800);
  server = startServer();
  await waitForHealth();
  owner = await login("Acceptance e2e after network loss");
  if (!workerProc || workerProc.exitCode !== null) {
    workerProc = startWorker();
  } else {
    const onlineAfterNet = await waitFor(async () => {
      const page = await api("/api/v1/workspace", { cookie: owner.cookie });
      return page.payload.data.worker?.reachability === "online" ? page : null;
    }, 40, 250);
    if (!onlineAfterNet) {
      if (workerProc) workerProc.kill("SIGKILL");
      workerProc = startWorker();
    }
  }
  await waitOnline(owner.cookie);
  const netDone = await waitFor(async () => {
    const items = await allMessages(netSession.payload.data.id, owner.cookie);
    return items.filter((item) => item.role === "assistant").length === 1 ? items : null;
  }, 160, 250);
  if (!netDone) {
    const session = await api(`/api/v1/sessions/${netSession.payload.data.id}`, { cookie: owner.cookie });
    const queue = await api(`/api/v1/sessions/${netSession.payload.data.id}/queue`, { cookie: owner.cookie });
    const workspace = await api("/api/v1/workspace", { cookie: owner.cookie });
    throw new Error(`network interruption did not complete: session=${session.payload.data.state} pending=${(queue.payload.data.pending ?? []).length} worker=${workspace.payload.data.worker?.reachability} log=${workerLog.slice(-800)}`);
  }

  const duplicateWorker = startWorker({ stdio: "pipe" });
  const duplicateExit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 4000);
    duplicateWorker.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  if (duplicateExit === "timeout") duplicateWorker.kill("SIGKILL");
  assert.notEqual(duplicateExit, 0, "second worker process with the same data dir is rejected");
  assert.notEqual(duplicateExit, "timeout", "duplicate worker exits instead of claiming");

  await stopWorker(owner.cookie);
  workerProc = startWorker({ FIXTURE_DELAY_MS: "1200" });
  await waitOnline(owner.cookie);
  const fenceSession = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Duplicate worker fence" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, fenceSession.payload.data.id, "fence-worker", "acc-fence-1");
  const fenceRunning = await waitFor(async () => {
    const session = await api(`/api/v1/sessions/${fenceSession.payload.data.id}`, { cookie: owner.cookie });
    return session.payload.data.state === "running" ? session : null;
  });
  assert.ok(fenceRunning, "turn is running before the rival worker starts");
  const rivalData = mkdtempSync(join(tmpdir(), "agentator-accept-rival-"));
  const rival = startWorker({ AGENT_DATA_DIR: rivalData, FIXTURE_DELAY_MS: "40" });
  const fenceDone = await waitFor(async () => {
    const items = await allMessages(fenceSession.payload.data.id, owner.cookie);
    const assistants = items.filter((item) => item.role === "assistant");
    if (assistants.length > 1) return { duplicate: true, assistants };
    const session = await api(`/api/v1/sessions/${fenceSession.payload.data.id}`, { cookie: owner.cookie });
    if (assistants.length === 1 || session.payload.data.state === "recovering") {
      return { duplicate: false, assistants, session };
    }
    return null;
  }, 120, 250);
  rival.kill("SIGKILL");
  assert.ok(fenceDone, "rival worker leaves one result or a visible recovering state");
  assert.equal(fenceDone.duplicate, false, "two worker processes do not duplicate the assistant message");
  await stopWorker(owner.cookie);
  workerProc = startWorker();
  await waitOnline(owner.cookie);
  const commitsBefore = Number(git(join(workspace, "RepoA"), ["rev-list", "--count", "HEAD"]));
  await stopWorker(owner.cookie);
  workerProc = startWorker({ FIXTURE_CRASH_AT: "after_commit", FIXTURE_DELAY_MS: "30" });
  await waitOnline(owner.cookie);
  const gitSession = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Git receipt loss", projectId: projectA.payload.data.id },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  await sendNative(owner, gitSession.payload.data.id, "FIXTURE_COMMIT receipt-loss", "acc-git-1");
  const committed = await waitFor(async () => {
    const count = Number(git(join(workspace, "RepoA"), ["rev-list", "--count", "HEAD"]));
    return count === commitsBefore + 1 ? count : null;
  }, 80, 250);
  assert.ok(committed, "fixture commit lands before the dropped acknowledgement");
  await stopWorker(owner.cookie, "SIGKILL");
  workerProc = startWorker({ FIXTURE_DELAY_MS: "30" });
  await waitOnline(owner.cookie);
  const gitSettled = await waitFor(async () => {
    const session = await api(`/api/v1/sessions/${gitSession.payload.data.id}`, { cookie: owner.cookie });
    const queue = await api(`/api/v1/sessions/${gitSession.payload.data.id}/queue`, { cookie: owner.cookie });
    if (["recovering", "idle", "failed"].includes(session.payload.data.state)) {
      return { session, queue };
    }
    return null;
  }, 80, 250);
  assert.ok(gitSettled, "receipt loss settles to a visible idle, failed, or recovering state");
  const commitsAfter = Number(git(join(workspace, "RepoA"), ["rev-list", "--count", "HEAD"]));
  assert.equal(commitsAfter, commitsBefore + 1, "Git receipt loss does not create a second commit");
  if (gitSettled.session.payload.data.state === "recovering") {
    assert.equal(gitSettled.session.payload.data.recovery?.exactlyOnce, false, "uncertain Git recovery does not claim exactly-once");
  }

  for (const window of ["before_dispatch", "after_dispatch", "before_ack"]) {
    await stopWorker(owner.cookie);
    workerProc = startWorker({ FIXTURE_CRASH_AT: window, FIXTURE_DELAY_MS: "30" });
    await waitOnline(owner.cookie);
    const crashSession = await api("/api/v1/sessions", {
      method: "POST",
      body: { title: `Crash ${window}` },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    await sendNative(owner, crashSession.payload.data.id, `crash ${window}`, `acc-crash-${window}`);
    const crashed = await waitFor(async () => {
      const session = await api(`/api/v1/sessions/${crashSession.payload.data.id}`, { cookie: owner.cookie });
      return ["running", "queued", "recovering"].includes(session.payload.data.state) ? session : null;
    }, 80, 250);
    assert.ok(crashed, `${window} crash window starts the turn`);
    await delay(500);
    const beforeRestart = await allMessages(crashSession.payload.data.id, owner.cookie);
    assert.ok(beforeRestart.filter((item) => item.role === "assistant").length <= 1, `${window} crash window does not duplicate the assistant message`);
    await stopWorker(owner.cookie, "SIGKILL");
    workerProc = startWorker({ FIXTURE_DELAY_MS: "30" });
    await waitOnline(owner.cookie);
    const recovered = await waitFor(async () => {
      const session = await api(`/api/v1/sessions/${crashSession.payload.data.id}`, { cookie: owner.cookie });
      const items = await allMessages(crashSession.payload.data.id, owner.cookie);
      const assistants = items.filter((item) => item.role === "assistant");
      const queue = await api(`/api/v1/sessions/${crashSession.payload.data.id}/queue`, { cookie: owner.cookie });
      if (assistants.length > 1) return { duplicate: true, session, assistants, queue };
      if (assistants.length === 1 || session.payload.data.state === "recovering" || (queue.payload.data.recovering ?? []).length > 0) {
        return { duplicate: false, session, assistants, queue };
      }
      return null;
    }, 120, 250);
    assert.ok(recovered, `${window} crash recovers to one result or a visible recovering state`);
    assert.equal(recovered.duplicate, false, `${window} recovery does not create a second assistant message`);
    if (window === "before_dispatch") {
      assert.ok(recovered.assistants.length <= 1, "before-dispatch recovery does not create a second command result");
    }
    if (window !== "before_dispatch" && recovered.assistants.length === 0) {
      assert.ok(
        recovered.session.payload.data.state === "recovering" || (recovered.queue.payload.data.recovering ?? []).length > 0,
        `${window} ambiguous crash leaves recovering visible`,
      );
    }
  }

  const loopDef = await publishWorkflow(owner, `ACC26 e2e loop ${Date.now()}`, [
    { id: "setItems", type: "set_variable", name: "items", value: { literal: ["a", "b"] } },
    {
      id: "loop1",
      type: "for_each",
      items: { var: "items" },
      itemVar: "step",
      blocks: [{ id: "pLoop", type: "prompt", label: "Loop", template: "Loop {{step}}", nativeMode: "agent" }],
    },
  ]);
  const loopSession = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Loop e2e" },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const loopStart = await startWorkflow(owner, loopSession.payload.data.id, loopDef, "loop", "acc-loop-1");
  const loopDone = await waitFor(async () => {
    const run = await api(`/api/v1/workflow-runs/${loopStart.payload.data.run.id}`, { cookie: owner.cookie });
    return run.payload.data.status === "completed" ? run : null;
  }, 80, 250);
  assert.ok(loopDone, "loop run completes");
  const loopMessages = await allMessages(loopSession.payload.data.id, owner.cookie);
  const loopWorkflow = loopMessages.filter((item) => item.origin === "workflow");
  assert.equal(loopWorkflow.length, 2, "loop run has no hidden extra turns");
  assert.equal(loopWorkflow[0]?.content.includes("Loop a"), true, "first loop message is Loop a");
  assert.equal(loopWorkflow[1]?.content.includes("Loop b"), true, "second loop message is Loop b");
  assert.equal(loopWorkflow.some((item) => item.content.includes("Loop c")), false, "loop run has no hidden extra turns");

  for (const definition of createdWorkflows) {
    const fresh = await api(`/api/v1/workflows/${definition.id}`, { cookie: owner.cookie });
    await api(`/api/v1/workflows/${definition.id}`, {
      method: "PATCH",
      body: { expectedRevision: fresh.payload.data.revision, archived: true },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
  }
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
