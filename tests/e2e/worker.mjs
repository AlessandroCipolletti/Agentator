import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `worker-e2e-${Date.now()}`;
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

const workspace = mkdtempSync(join(tmpdir(), "agentator-e2e-ws-"));
const dataDir = mkdtempSync(join(tmpdir(), "agentator-e2e-data-"));
mkdirSync(join(workspace, "RepoA"));
writeFileSync(join(workspace, "RepoA", "README.md"), "fixture\n");
const secretFile = join(dataDir, "worker.secret");

const enrolled = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$enrolled = (new Agentator\\Server\\Auth\\WorkerAuth($pdo))->enroll("E2E worker", "0.0.0");
echo json_encode($enrolled);
`], { cwd: repo, encoding: "utf8" });
assert.equal(enrolled.status, 0, enrolled.stderr);
const worker = JSON.parse(enrolled.stdout);
writeFileSync(secretFile, worker.secret + "\n", { mode: 0o600 });
const bumped = spawnSync("php", ["-r", `
require "apps/server/vendor/autoload.php";
$config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
$pdo = Agentator\\Server\\Persistence\\Database::connect($config);
$statement = $pdo->prepare("UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 SECOND) WHERE installation_id = :installation_id AND status = 'enrolled'");
$statement->execute(["installation_id" => $argv[1] ?? ""]);
`, worker.installationId], { cwd: repo, encoding: "utf8" });
assert.equal(bumped.status, 0, bumped.stderr);

let server = startServer();
let workerProc = null;

try {
  await waitForHealth();
  const login = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Worker e2e" },
  });
  assert.equal(login.response.status, 200);
  const cookie = cookieFrom(login.response);
  const csrf = login.payload.data.csrfToken;

  const cookieOnWorker = await api("/api/v1/worker/heartbeat", {
    method: "POST",
    body: { start: false },
    cookie,
  });
  assert.equal(cookieOnWorker.response.status, 401);

  const queued = spawnSync("php", ["apps/server/bin/enqueue-command.php", "--type=fixture.echo", "--message=offline-once", `--dedup=e2e-${worker.id}`, `--installation-id=${worker.installationId}`], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(queued.status, 0, queued.stderr);
  const command = JSON.parse(queued.stdout);
  assert.equal(command.status, "queued");

  const before = await api("/api/v1/workspace", { cookie });
  assert.equal(before.payload.data.worker.installationId, worker.installationId);
  assert.equal(before.payload.data.worker.reachability, "offline");
  assert.equal(before.payload.data.commands.some((item) => item.id === command.id && item.status === "queued"), true);

  workerProc = spawn("node", ["apps/worker/dist/cli.js", "start"], {
    cwd: repo,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: "http://127.0.0.1:18200",
      WORKER_ID: worker.installationId,
      WORKER_SECRET_REF: `file:${secretFile}`,
      WORKSPACE_ROOT: workspace,
      MAX_CONCURRENT_SESSIONS: "1",
      POLL_INTERVAL_MS: "500",
      GROK_ADAPTER: "acp-stdio",
      AGENT_DATA_DIR: dataDir,
    },
    stdio: "ignore",
  });

  let succeeded = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await delay(250);
    const workspaceState = await api("/api/v1/workspace", { cookie });
    succeeded = workspaceState.payload.data.commands.find((item) => item.id === command.id && item.status === "succeeded");
    if (succeeded) break;
  }
  assert.ok(succeeded, "offline fixture command executed after worker restart");
  const listen = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", String(workerProc.pid)], { encoding: "utf8" });
  assert.equal((listen.stdout ?? "").trim(), "", "worker process opens no inbound listen socket");
  const receipt = JSON.parse(readFileSync(join(dataDir, "receipts", `${command.id}.json`), "utf8"));
  assert.equal(receipt.executed, true);
  assert.equal(receipt.message, "offline-once");
  const receiptStatBefore = readFileSync(join(dataDir, "receipts", `${command.id}.json`), "utf8");

  workerProc.kill("SIGINT");
  await new Promise((resolve) => workerProc.on("exit", resolve));
  workerProc = spawn("node", ["apps/worker/dist/cli.js", "start"], {
    cwd: repo,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: "http://127.0.0.1:18200",
      WORKER_ID: worker.installationId,
      WORKER_SECRET_REF: `file:${secretFile}`,
      WORKSPACE_ROOT: workspace,
      MAX_CONCURRENT_SESSIONS: "1",
      POLL_INTERVAL_MS: "500",
      GROK_ADAPTER: "acp-stdio",
      AGENT_DATA_DIR: dataDir,
    },
    stdio: "ignore",
  });
  await delay(1500);
  const receiptStatAfter = readFileSync(join(dataDir, "receipts", `${command.id}.json`), "utf8");
  assert.equal(receiptStatAfter, receiptStatBefore);
  const afterRestart = await api("/api/v1/workspace", { cookie });
  assert.equal(afterRestart.payload.data.commands.find((item) => item.id === command.id)?.status, "succeeded");

  const folders = await api("/api/v1/workspace/folders", { cookie });
  assert.equal(folders.payload.data.items.some((item) => item.relativePath === "RepoA"), true);

  const second = spawn("node", ["apps/worker/dist/cli.js", "start"], {
    cwd: repo,
    env: {
      ...process.env,
      CONTROL_PLANE_URL: "http://127.0.0.1:18200",
      WORKER_ID: worker.installationId,
      WORKER_SECRET_REF: `file:${secretFile}`,
      WORKSPACE_ROOT: workspace,
      MAX_CONCURRENT_SESSIONS: "1",
      POLL_INTERVAL_MS: "500",
      GROK_ADAPTER: "acp-stdio",
      AGENT_DATA_DIR: dataDir,
    },
    stdio: "ignore",
  });
  const secondExit = await Promise.race([
    new Promise((resolve) => second.on("exit", resolve)),
    delay(1500).then(() => "timeout"),
  ]);
  assert.notEqual(secondExit, "timeout");
  second.kill("SIGTERM");

  const staleRefresh = await api("/api/v1/workspace/refresh", {
    method: "POST",
    body: { expectedRevision: 0 },
    cookie,
    csrf,
  });
  assert.equal(staleRefresh.response.status, 409);
  const refresh = await api("/api/v1/workspace/refresh", { method: "POST", body: {}, cookie, csrf });
  assert.equal(refresh.response.status, 200);

  const changes = await api("/api/v1/changes?after=0", { cookie });
  assert.equal(changes.payload.data.resyncRequired, false);
  assert.ok(changes.payload.data.items.length > 0);
} finally {
  if (workerProc) workerProc.kill("SIGINT");
  server.kill("SIGTERM");
}
