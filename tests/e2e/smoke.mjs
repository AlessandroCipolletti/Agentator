import "./isolate.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isApiEnvelope, JSON_BODY_MAX_BYTES } from "../../packages/contracts/dist/index.js";

const server = spawn("php", ["-S", "127.0.0.1:18200", "-t", "apps/server/public", "apps/server/public/router.php"], {
  cwd: new URL("../..", import.meta.url),
  stdio: "ignore",
});

async function waitForHealth() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const response = await fetch("http://127.0.0.1:18200/api/v1/health");
      return response;
    } catch {
      await delay(150);
    }
  }
  throw new Error("PHP health endpoint did not start");
}

try {
  const response = await waitForHealth();
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(isApiEnvelope(payload), true);
  assert.equal(payload.ok, true);
  assert.equal(payload.data.database, "reachable");
  assert.equal(payload.data.config, "ok");
  assert.equal(response.headers.get("x-request-id"), payload.requestId);
  const text = JSON.stringify(payload);
  assert.equal(text.includes("DB_PASSWORD"), false);
  assert.equal(text.includes("local-dev-only"), false);

  const missing = await fetch("http://127.0.0.1:18200/api/v1/sessions");
  const missingPayload = await missing.json();
  assert.equal(missing.status, 401);
  assert.equal(isApiEnvelope(missingPayload), true);
  assert.equal(missingPayload.error.code, "auth");

  const oversized = await fetch("http://127.0.0.1:18200/api/v1/health", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "smoke-oversize",
    },
    body: JSON.stringify({ pad: "a".repeat(JSON_BODY_MAX_BYTES) }),
  });
  assert.equal(oversized.status, 400);

  const staticFile = fileURLToPath(new URL("../../apps/server/public/smoke-static.txt", import.meta.url));
  writeFileSync(staticFile, "static-ok\n");
  try {
    const staticResponse = await fetch("http://127.0.0.1:18200/smoke-static.txt");
    assert.equal(staticResponse.status, 200);
    assert.equal(await staticResponse.text(), "static-ok\n");
    assert.match(staticResponse.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal(staticResponse.headers.get("x-frame-options"), "DENY");
  } finally {
    unlinkSync(staticFile);
  }

  console.log("PASS php-to-typescript health smoke");
} finally {
  server.kill("SIGTERM");
}
