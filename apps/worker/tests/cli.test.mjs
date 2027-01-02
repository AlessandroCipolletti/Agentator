import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

test("credentials add accepts a priority and list prints it without the secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentator-cli-"));
  const secret = "gb_cli_priority_key_55bb";
  try {
    const added = spawnSync("node", ["dist/cli.js", "credentials-add", "priority-key", "2"], {
      cwd: root,
      encoding: "utf8",
      input: `${secret}\n`,
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(added.status, 0);
    assert.equal(added.stdout.includes(secret), false);
    assert.match(added.stdout, /added alias priority-key/);
    assert.match(added.stdout, /priority 2/);
    const listed = spawnSync("node", ["dist/cli.js", "credentials-list"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(listed.status, 0);
    assert.equal(listed.stdout.includes(secret), false);
    assert.match(listed.stdout, /priority-key/);
    assert.match(listed.stdout, /\t2\t/);
    const stored = readFileSync(join(dir, "profiles.json"), "utf8");
    assert.equal(stored.includes(secret), false);
    assert.match(stored, /"priority": 2/);
    const missing = spawnSync("node", ["dist/cli.js", "credentials-add"], {
      cwd: root,
      encoding: "utf8",
      input: `${secret}\n`,
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /invalid_alias/);
    const extra = spawnSync("node", ["dist/cli.js", "credentials-add", "priority-key", "2", "extra"], {
      cwd: root,
      encoding: "utf8",
      input: `${secret}\n`,
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /unexpected_argument/);
    const dashed = spawnSync("node", ["dist/cli.js", "credentials-add", "--", "dash-key", "1"], {
      cwd: root,
      encoding: "utf8",
      input: `${secret}\n`,
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(dashed.status, 0);
    assert.match(dashed.stdout, /added alias dash-key/);
    assert.match(dashed.stdout, /priority 1/);
    const inference = spawnSync("node", ["dist/cli.js", "credentials-add", "--", "inference-key", "1"], {
      cwd: root,
      encoding: "utf8",
      input: "xai-inference-key\n",
      env: {
        ...process.env,
        AGENT_DATA_DIR: dir,
        AGENTATOR_CREDENTIAL_STORE: "file",
      },
    });
    assert.equal(inference.status, 0);
    assert.match(inference.stdout, /added alias inference-key/);
    assert.equal(inference.stdout.includes("xai-inference-key"), false);
    assert.equal(inference.stderr.includes("xai-inference-key"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
