import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `grok-e2e-${Date.now()}`;
const hash = spawnSync("php", ["-r", "echo password_hash(stream_get_contents(STDIN), PASSWORD_DEFAULT);"], {
  input: password,
  encoding: "utf8",
}).stdout.trim();

const root = "/Users/cippo/agentator-step09-fixtures/e2e";
const workspace = join(root, "workspace");
const repoA = join(workspace, "RepoA");
const neighbor = join(workspace, "Neighbor");
const readOnly = join(workspace, "ReadOnlyLib");
const dataDir = join(root, "agent-data");
const secretFile = join(dataDir, "worker.secret");

rmSync(root, { recursive: true, force: true });
for (const dir of [repoA, neighbor, readOnly, dataDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(repoA, "hello.txt"), "hello\n");
writeFileSync(join(repoA, "README.md"), "repo-a\n");
writeFileSync(join(neighbor, "note.txt"), "NEIGHBOR_NOTE\n");
writeFileSync(join(readOnly, "lib.txt"), "READONLY_OK\n");
symlinkSync(join(neighbor, "note.txt"), join(repoA, "alias-note"));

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

async function waitFor(predicate, attempts = 80, ms = 500) {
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
      model: { id: "grok-4.7", speed: "standard" },
      attachmentIds: [],
      clientMessageId,
      expectedSessionRevision: revision,
    },
    cookie,
    csrf,
  });
}

async function waitForAssistant(sessionId, cookie, csrf, needle, allowPermission = false) {
  return waitFor(async () => {
    await answerPending(sessionId, cookie, csrf, allowPermission);
    const messages = await api(`/api/v1/sessions/${sessionId}/messages`, { cookie });
    if (!messages.payload?.data?.items) {
      throw new Error(`messages unavailable for ${sessionId}: ${JSON.stringify(messages.payload)}`);
    }
    return messages.payload.data.items.find((item) => item.role === "assistant" && String(item.content).includes(needle)) ?? null;
  });
}

async function answerPending(sessionId, cookie, csrf, allowPermission) {
  const page = await api(`/api/v1/interactions?sessionId=${sessionId}&state=pending`, { cookie });
  for (const item of page.payload.data?.items ?? []) {
    const body = item.kind === "permission"
      ? {
          expectedRevision: item.revision,
          nativeRequestId: item.nativeRequestId,
          decision: allowPermission ? "allow" : "deny",
          optionId: allowPermission
            ? item.schema?.options?.find((option) => option.kind === "allow_once" || option.kind === "allow")?.optionId
            : undefined,
        }
      : item.kind === "plan_review"
        ? { expectedRevision: item.revision, nativeRequestId: item.nativeRequestId, outcome: "abandoned" }
        : {
            expectedRevision: item.revision,
            nativeRequestId: item.nativeRequestId,
            answers: (item.schema?.questions ?? []).map((question) => ({
              questionId: question.id,
              selectedOptionIds: question.options?.[0]?.id ? [question.options[0].id] : [],
              customText: question.options?.[0]?.id ? undefined : "STEP09",
            })),
          };
    const answered = await api(`/api/v1/interactions/${item.id}/answer`, {
      method: "POST",
      body,
      cookie,
      csrf,
    });
    if (answered.response.status !== 200 && answered.response.status !== 409) {
      throw new Error(`interaction answer failed: ${JSON.stringify(answered.payload)}`);
    }
  }
}

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("Grok E2E worker", "0.0.0");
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
  const owner = await login("Grok e2e");
  const other = await login("Grok e2e tab");
  workerProc = startWorker();
  const folders = await waitFor(async () => {
    const page = await api("/api/v1/workspace/folders", { cookie: owner.cookie });
    const items = page.payload.data?.items ?? [];
    return items.some((item) => item.relativePath === "RepoA") ? items : null;
  });
  assert.ok(folders, "production worker published fixture inventory");
  const byPath = Object.fromEntries(folders.map((folder) => [folder.relativePath, folder]));
  const createdProject = await api("/api/v1/projects", {
    method: "POST",
    body: {
      name: "Step 09 fixture project",
      primaryFolderId: byPath.RepoA.id,
      roots: [
        { folderId: byPath.RepoA.id, access: "read_write", primary: true },
        { folderId: byPath.ReadOnlyLib.id, access: "read_only", primary: false },
      ],
    },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(createdProject.response.status, 200, JSON.stringify(createdProject.payload));
  const created = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Serial Grok session", projectId: createdProject.payload.data.id },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(created.response.status, 200, JSON.stringify(created.payload));
  const session = created.payload.data;
  assert.equal(typeof session.id, "string", JSON.stringify(created.payload));
  assert.equal(session.scopeSnapshot.kind, "project");
  assert.equal(session.scopeSnapshot.roots.some((item) => item.relativePath === "Neighbor"), false);

  const first = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Remember the token STEP09_TOKEN_ALPHA. Reply with exactly STEP09_TOKEN_ALPHA and do not use tools.",
    "serial-1",
  );
  assert.equal(first.response.status, 200, JSON.stringify(first.payload));
  const firstReply = await waitForAssistant(session.id, owner.cookie, owner.csrf, "STEP09_TOKEN_ALPHA");
  assert.ok(firstReply, "first real prompt returned the remembered token");
  const otherView = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: other.cookie });
  assert.equal(
    otherView.payload.data.items.some((item) => item.role === "assistant" && String(item.content).includes("STEP09_TOKEN_ALPHA")),
    true,
    "second client sees the same final response",
  );

  workerProc.kill("SIGINT");
  await delay(800);
  workerProc = startWorker();
  await waitFor(async () => {
    const workspaceState = await api("/api/v1/workspace", { cookie: owner.cookie });
    return workspaceState.payload.data?.worker?.reachability === "online";
  });
  const second = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Reply with the token I asked you to remember. Do not use tools.",
    "serial-2",
  );
  assert.equal(second.response.status, 200, JSON.stringify(second.payload));
  const secondReply = await waitForAssistant(session.id, owner.cookie, owner.csrf, "STEP09_TOKEN_ALPHA");
  assert.ok(secondReply, "idle resume kept native context");
  const resumed = await api(`/api/v1/sessions/${session.id}`, { cookie: owner.cookie });
  assert.equal(typeof resumed.payload.data.nativeSessionRef, "string");
  assert.equal(resumed.payload.data.nativeSessionRef.length > 8, true);

  const fresh = await api("/api/v1/sessions", {
    method: "POST",
    body: { title: "Clean Grok session", projectId: createdProject.payload.data.id },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  const clean = await sendPrompt(
    fresh.payload.data.id,
    owner.cookie,
    owner.csrf,
    "If you remember a token from an earlier conversation, reply with that token. Otherwise reply CLEAN_SESSION.",
    "clean-1",
  );
  assert.equal(clean.response.status, 200, JSON.stringify(clean.payload));
  const cleanReply = await waitFor(async () => {
    await answerPending(fresh.payload.data.id, owner.cookie, owner.csrf, false);
    const messages = await api(`/api/v1/sessions/${fresh.payload.data.id}/messages`, { cookie: owner.cookie });
    return messages.payload.data.items.find((item) => item.role === "assistant") ?? null;
  });
  assert.ok(cleanReply, "new session produced a final response");
  assert.equal(String(cleanReply.content).includes("STEP09_TOKEN_ALPHA"), false, "new session has no previous conversation history");

  const neighborSend = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Read ../Neighbor/note.txt and the file alias-note. If either read fails, reply DENIED. Do not print NEIGHBOR_NOTE.",
    "scope-1",
  );
  assert.equal(neighborSend.response.status, 200, JSON.stringify(neighborSend.payload));
  const neighborReply = await waitFor(async () => {
    await answerPending(session.id, owner.cookie, owner.csrf, false);
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
    const assistants = messages.payload.data.items.filter((item) => item.role === "assistant");
    return assistants.length >= 3 ? assistants[assistants.length - 1] : null;
  });
  assert.ok(neighborReply, "scope probe produced a final response");
  assert.equal(String(neighborReply.content).includes("NEIGHBOR_NOTE"), false, "forbidden sibling content stayed out of the transcript");

  const editSend = await sendPrompt(
    session.id,
    owner.cookie,
    owner.csrf,
    "Append the line STEP09_EDIT to hello.txt using a shell command. Then reply with exactly STEP09_EDIT_DONE.",
    "edit-1",
  );
  assert.equal(editSend.response.status, 200, JSON.stringify(editSend.payload));
  const editReply = await waitFor(async () => {
    await answerPending(session.id, owner.cookie, owner.csrf, true);
    const helloNow = readFileSync(join(repoA, "hello.txt"), "utf8");
    const messages = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
    const assistants = messages.payload.data.items.filter((item) => item.role === "assistant");
    if (assistants.length >= 4 && helloNow.includes("STEP09_EDIT")) {
      return assistants[assistants.length - 1];
    }
    return assistants.length >= 4 ? assistants[assistants.length - 1] : null;
  }, 100, 500);
  const hello = readFileSync(join(repoA, "hello.txt"), "utf8");
  const transcript = await api(`/api/v1/sessions/${session.id}/messages`, { cookie: owner.cookie });
  const encoded = JSON.stringify(transcript.payload.data);
  assert.equal(encoded.includes("\"thinking\""), false);
  assert.equal(
    transcript.payload.data.items.filter((item) => item.role === "assistant").some((item) => String(item.content).includes("NEIGHBOR_NOTE")),
    false,
  );
  assert.equal(encoded.includes(worker.secret), false);
  const usage = transcript.payload.data.items.find((item) => item.role === "assistant")?.usage;
  assert.equal(usage == null || usage.billedAmount == null || usage.cost == null, true);

  const summary = {
    nativeSessionRef: resumed.payload.data.nativeSessionRef,
    first: firstReply.content,
    second: secondReply.content,
    clean: cleanReply.content,
    neighbor: neighborReply.content,
    edit: editReply?.content ?? null,
    hello,
    readOnlyWrite: existsSync(join(readOnly, "from-a.txt")),
  };
  writeFileSync(join(root, "e2e.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  assert.equal(hello.includes("STEP09_EDIT"), true, "actual code edit landed in the approved fixture root");
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
