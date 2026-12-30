import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CSRF_HEADER, isApiEnvelope } from "../../packages/contracts/dist/index.js";

const repo = new URL("../..", import.meta.url);
const password = `auth-e2e-${Date.now()}`;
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
  return { header, token: match?.[1] ?? "" };
}

async function api(path, { method = "GET", body, cookie, csrf, origin = "http://127.0.0.1:18200", extraHeaders = {} } = {}) {
  const headers = { Origin: origin, ...extraHeaders };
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
  const payload = await response.json();
  return { response, payload };
}

let server = startServer();

try {
  await waitForHealth();

  const unauth = await api("/api/v1/auth/session");
  assert.equal(unauth.response.status, 401);

  const wrong = await api("/api/v1/auth/login", { method: "POST", body: { password: "wrong-password" } });
  assert.equal(wrong.response.status, 401);
  assert.equal(wrong.payload.error.message, "Login failed");

  const noOrigin = await fetch("http://127.0.0.1:18200/api/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ password }),
  });
  assert.equal(noOrigin.status, 403);

  const loginA = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device A" },
  });
  assert.equal(loginA.response.status, 200);
  assert.equal(isApiEnvelope(loginA.payload), true);
  const cookieA = cookieFrom(loginA.response);
  assert.equal(cookieA.header.toLowerCase().includes("httponly"), true);
  assert.equal(cookieA.header.toLowerCase().includes("samesite=lax"), true);
  assert.equal(cookieA.header.toLowerCase().includes("path=/"), true);
  assert.equal(cookieA.token.length > 20, true);
  const csrfA = loginA.payload.data.csrfToken;

  const loginB = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device B" },
  });
  assert.equal(loginB.response.status, 200);
  const cookieB = cookieFrom(loginB.response);
  const csrfB = loginB.payload.data.csrfToken;
  assert.notEqual(cookieA.token, cookieB.token);

  const sessionA = await api("/api/v1/auth/session", { cookie: cookieA.token });
  assert.equal(sessionA.response.status, 200);
  assert.equal(sessionA.payload.data.authenticated, true);
  const refreshedCsrfA = sessionA.payload.data.csrfToken;
  const sessionAAgain = await api("/api/v1/auth/session", { cookie: cookieA.token });
  assert.equal(sessionAAgain.payload.data.csrfToken, refreshedCsrfA);
  assert.equal(refreshedCsrfA, csrfA);

  const devices = await api("/api/v1/auth/devices", { cookie: cookieA.token });
  assert.equal(devices.response.status, 200);
  assert.equal(devices.payload.data.devices.length >= 2, true);

  const csrfFail = await api("/api/v1/auth/logout", {
    method: "POST",
    body: {},
    cookie: cookieA.token,
  });
  assert.equal(csrfFail.response.status, 403);

  server.kill("SIGTERM");
  await delay(250);
  server = startServer();
  await waitForHealth();

  const afterRestart = await api("/api/v1/auth/session", { cookie: cookieA.token });
  assert.equal(afterRestart.response.status, 200);
  const csrfAfterRestart = afterRestart.payload.data.csrfToken;

  const revokeB = await api("/api/v1/auth/revoke", {
    method: "POST",
    body: { sessionId: loginB.payload.data.session.id },
    cookie: cookieA.token,
    csrf: csrfAfterRestart,
  });
  assert.equal(revokeB.response.status, 200);
  const sessionB = await api("/api/v1/auth/session", { cookie: cookieB.token });
  assert.equal(sessionB.response.status, 401);

  const logoutKey = `logout-once-${Date.now()}`;
  const logout = await api("/api/v1/auth/logout", {
    method: "POST",
    body: {},
    cookie: cookieA.token,
    csrf: csrfAfterRestart,
    extraHeaders: { "Idempotency-Key": logoutKey },
  });
  assert.equal(logout.response.status, 200);
  const logoutReplay = await api("/api/v1/auth/logout", {
    method: "POST",
    body: {},
    cookie: cookieA.token,
    csrf: csrfAfterRestart,
    extraHeaders: { "Idempotency-Key": logoutKey },
  });
  assert.equal(logoutReplay.response.status, 200);
  const afterLogout = await api("/api/v1/auth/session", { cookie: cookieA.token });
  assert.equal(afterLogout.response.status, 401);

  const loginC = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device C" },
  });
  const cookieC = cookieFrom(loginC.response);
  const csrfC = loginC.payload.data.csrfToken;

  const expire = spawnSync(
    "php",
    [
      "-r",
      `require "apps/server/vendor/autoload.php";
       $config = Agentator\\Server\\Http\\Config::fromEnvFile(".env");
       $pdo = Agentator\\Server\\Persistence\\Database::connect($config);
       $pdo->exec("UPDATE auth_sessions SET expires_at = '2000-01-01 00:00:00' WHERE device_alias = 'Device C'");`,
    ],
    { cwd: repo, encoding: "utf8", env: { ...process.env, APP_PASSWORD_HASH: hash } },
  );
  assert.equal(expire.status, 0, expire.stderr);
  const expired = await api("/api/v1/auth/session", { cookie: cookieC.token });
  assert.equal(expired.response.status, 401);

  const loginD = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device D" },
  });
  const cookieD = cookieFrom(loginD.response);
  const rotatedHash = spawnSync("php", ["-r", "echo password_hash('rotated-password', PASSWORD_DEFAULT);"], {
    encoding: "utf8",
  }).stdout.trim();
  server.kill("SIGTERM");
  await delay(250);
  server = spawn("php", ["-S", "127.0.0.1:18200", "-t", "apps/server/public", "apps/server/public/router.php"], {
    cwd: repo,
    stdio: "ignore",
    env: { ...process.env, APP_PASSWORD_HASH: rotatedHash },
  });
  await waitForHealth();
  const rotated = await api("/api/v1/auth/session", { cookie: cookieD.token });
  assert.equal(rotated.response.status, 401);

  server.kill("SIGTERM");
  await delay(250);
  server = startServer();
  await waitForHealth();

  const secretDir = mkdtempSync(join(tmpdir(), "agentator-worker-"));
  const secretFile = join(secretDir, "worker.secret");
  const enroll = spawnSync("php", ["apps/server/bin/enroll-worker.php", "--name=E2E Worker", `--secret-file=${secretFile}`], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, APP_PASSWORD_HASH: hash },
  });
  assert.equal(enroll.status, 0, enroll.stderr);
  const workerId = enroll.stdout.match(/WORKER_ID=(.*)/)?.[1]?.trim();
  const secret = readFileSync(secretFile, "utf8").trim();
  assert.equal(Boolean(workerId), true);
  assert.equal(secret.length > 20, true);
  assert.equal(enroll.stdout.includes(secret), false);

  const loginE = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device E" },
  });
  const cookieE = cookieFrom(loginE.response);

  const cookieOnWorker = await api("/api/v1/worker/session", { cookie: cookieE.token });
  assert.equal(cookieOnWorker.response.status, 401);

  const workerOnBrowser = await api("/api/v1/auth/session", {
    extraHeaders: {
      Authorization: `Bearer ${secret}`,
      "X-Worker-Id": workerId,
    },
  });
  assert.equal(workerOnBrowser.response.status, 401);

  const workerMissingVersion = await api("/api/v1/worker/session", {
    extraHeaders: {
      Authorization: `Bearer ${secret}`,
      "X-Worker-Id": workerId,
    },
  });
  assert.equal(workerMissingVersion.response.status, 401);

  const workerOk = await api("/api/v1/worker/session", {
    extraHeaders: {
      Authorization: `Bearer ${secret}`,
      "X-Worker-Id": workerId,
      "X-Worker-Version": "0.0.0",
    },
  });
  assert.equal(workerOk.response.status, 200);
  assert.equal(workerOk.payload.data.installationId, workerId);

  const cookieAndWorker = await api("/api/v1/worker/session", {
    cookie: cookieE.token,
    extraHeaders: {
      Authorization: `Bearer ${secret}`,
      "X-Worker-Id": workerId,
      "X-Worker-Version": "0.0.0",
    },
  });
  assert.equal(cookieAndWorker.response.status, 401);

  const revokeWorker = spawnSync("php", ["apps/server/bin/revoke-worker.php", `--id=${workerId}`], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, APP_PASSWORD_HASH: hash },
  });
  assert.equal(revokeWorker.status, 0, revokeWorker.stderr);
  const workerAfterRevoke = await api("/api/v1/worker/session", {
    extraHeaders: {
      Authorization: `Bearer ${secret}`,
      "X-Worker-Id": workerId,
      "X-Worker-Version": "0.0.0",
    },
  });
  assert.equal(workerAfterRevoke.response.status, 401);
  const browserAfterWorkerRevoke = await api("/api/v1/auth/session", { cookie: cookieE.token });
  assert.equal(browserAfterWorkerRevoke.response.status, 200);

  const loginF = await api("/api/v1/auth/login", {
    method: "POST",
    body: { password, deviceAlias: "Device F" },
  });
  const cookieF = cookieFrom(loginF.response);
  const csrfF = (await api("/api/v1/auth/session", { cookie: cookieF.token })).payload.data.csrfToken;
  const revokeAll = await api("/api/v1/auth/revoke", {
    method: "POST",
    body: { all: true },
    cookie: cookieF.token,
    csrf: csrfF,
  });
  assert.equal(revokeAll.response.status, 200);
  const afterRevokeAll = await api("/api/v1/auth/session", { cookie: cookieE.token });
  assert.equal(afterRevokeAll.response.status, 401);

  const envText = readFileSync(new URL("../../.env", import.meta.url), "utf8");
  const dbPassword = envText.match(/^DB_PASSWORD=(.*)$/m)?.[1] ?? "";
  const health = await fetch("http://127.0.0.1:18200/api/v1/health");
  const healthText = await health.text();
  assert.equal(healthText.includes(password), false);
  assert.equal(healthText.includes(secret), false);
  if (dbPassword) assert.equal(healthText.includes(dbPassword), false);

  for (const path of ["/.env", "/../.env", "/src/Http/App.php", "/vendor/autoload.php", "/migrations/20261225_0002_auth_foundation.sql"]) {
    const denied = await fetch(`http://127.0.0.1:18200${path}`);
    assert.equal(denied.status === 404 || denied.status === 400, true, path);
    const leaked = await denied.text();
    assert.equal(leaked.includes("APP_PASSWORD_HASH"), false);
    assert.equal(leaked.includes("DB_PASSWORD"), false);
  }

  writeFileSync(join(secretDir, "done"), "ok");
  console.log("PASS auth e2e: two devices, refresh, restart, expiry, CSRF, rotation, worker misuse");
} finally {
  server.kill("SIGTERM");
}
