import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const repo = new URL("../..", import.meta.url);
const server = spawn("php", ["-S", "127.0.0.1:18200", "-t", "apps/server/public", "apps/server/public/router.php"], {
  cwd: repo,
  stdio: "ignore",
});

async function waitForHealth(base) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(`${base}/api/v1/health`);
      if (response.ok) return true;
    } catch {
      // retry
    }
    await delay(150);
  }
  return false;
}

async function status(base, path) {
  const response = await fetch(`${base}${path}`);
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

async function probe(base) {
  const denied = [
    "/.env",
    "/.env.local",
    "/index.php",
    "/router.php",
    "/.htaccess",
    "/vendor/autoload.php",
    "/storage",
    "/logs",
    "/backup",
    "/backups",
    "/attachments",
    "/apps/server/src/Http/App.php",
    "/.git/config",
  ];
  for (const path of denied) {
    const result = await status(base, path);
    assert.equal(result.status, 404, `${path} is not publicly readable on ${base}`);
    assert.equal(result.text.includes("<?php"), false, `${path} does not leak PHP source`);
    assert.equal(result.text.includes("APP_PASSWORD_HASH"), false, `${path} does not leak password hashes`);
    assert.equal(result.headers.get("access-control-allow-origin"), null, `${path} does not send broad CORS`);
  }
  const health = await fetch(`${base}/api/v1/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-frame-options"), "DENY");
  assert.match(health.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(health.headers.get("access-control-allow-origin"), null);
  assert.equal(health.headers.get("strict-transport-security"), null);
}

try {
  assert.equal(await waitForHealth("http://127.0.0.1:18200"), true, "PHP health endpoint did not start");
  await probe("http://127.0.0.1:18200");
  if (await waitForHealth("http://127.0.0.1:8200")) {
    await probe("http://127.0.0.1:8200");
  }
  console.log("PASS security host probes deny private files and PHP source");
} finally {
  server.kill("SIGTERM");
}
