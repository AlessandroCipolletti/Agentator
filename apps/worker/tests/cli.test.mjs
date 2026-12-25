import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, env = {}) {
  return spawnSync("node", ["dist/cli.js", command], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("worker check succeeds when local private env is present", () => {
  const result = run("check");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /worker check: config present/);
  assert.equal(result.stdout.includes("WORKER_SECRET_REF"), false);
});

test("worker check fails closed when required keys are placeholders", () => {
  const result = run("check", {
    CONTROL_PLANE_URL: "https://orchestrator.example.com",
    WORKER_ID: "<enrolled-id>",
    WORKER_SECRET_REF: "<keychain-ref>",
    WORKSPACE_ROOT: "/Users/owner/Workspace",
    MAX_CONCURRENT_SESSIONS: "3",
    POLL_INTERVAL_MS: "2500",
    GROK_ADAPTER: "acp-stdio",
    AGENT_DATA_DIR: "<private-directory>",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /config incomplete/);
});

test("worker start is no longer a Step 05 no-op", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(resolve(root, "src/cli.ts"), "utf8");
  assert.match(source, /startWorker/);
  assert.equal(source.includes("Heartbeat and polling are Step 06"), false);
});
