import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { addUserApiKey, applyRemotePolicy, listAliases, loadProfileSecret, loadProfiles, markProfileHealth, removeProfile } from "../dist/credentials/store.js";
import { resolveDispatchProfile } from "../dist/credentials/policy.js";
import { isPrivateCommitPath } from "../dist/git/policy.js";
import { maskSecret } from "../dist/credentials/mask.js";
import { envContainsSecrets, injectProfileCredential, sanitizeAgentEnv } from "../dist/security/env.js";
import { publishPayload } from "../dist/credentials/status.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function tempDir() {
  return mkdtempSync(join(tmpdir(), "agentator-cred-"));
}

test("masking hides all but the last four characters", () => {
  assert.equal(maskSecret("gb_live_example_9f2a"), "****9f2a");
});

test("file secret store round-trips without writing the secret into profiles.json", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    const profile = addUserApiKey(dir, "build-user", "gb_test_user_key_9f2a", env);
    assert.equal(profile.maskedIdentifier, "****9f2a");
    assert.equal(loadProfileSecret(dir, profile, env), "gb_test_user_key_9f2a");
    const stored = readFileSync(join(dir, "profiles.json"), "utf8");
    assert.equal(stored.includes("gb_test_user_key_9f2a"), false);
    assert.equal(listAliases(dir).some((item) => item.alias === "build-user"), true);
    removeProfile(dir, "build-user", env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inference keys are rejected and disabled profiles fail closed", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    assert.throws(() => addUserApiKey(dir, "bad", "xai-inference-key", env), /inference_key_rejected/);
    addUserApiKey(dir, "build-user", "gb_test_user_key_9f2a", env);
    const profiles = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"));
    profiles.profiles = profiles.profiles.map((item) => item.alias === "cached-login" ? { ...item, enabled: false, health: "disabled" } : item);
    writeFileSync(join(dir, "profiles.json"), JSON.stringify(profiles));
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7", env }), /profile_disabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allowlist rejects fast routing and unknown models at local dispatch", () => {
  const dir = tempDir();
  try {
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "claude-opus-5" }), /unsupported_capability/);
    const fast = resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7", speed: "fast" });
    assert.equal(fast.identityRef, "cached-grok-login");
    const decision = resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7", speed: "standard" });
    assert.equal(decision.identityRef, "cached-grok-login");
    assert.equal(decision.secret, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cached owner budget fails closed at local dispatch when billed usage is unknown", () => {
  const dir = tempDir();
  try {
    assert.throws(() => resolveDispatchProfile({
      agentDataDir: dir,
      alias: "cached-login",
      model: "grok-4.7",
      budget: { maxTurns: 2, timeCapSeconds: 30, maxParallelSessions: 1, hardDollarCap: 1, requirePreciseDollarCap: true },
      billedClass: "unknown",
    }), /budget_data_unavailable/);
    assert.throws(() => resolveDispatchProfile({
      agentDataDir: dir,
      alias: "cached-login",
      model: "grok-4.7",
      budget: { maxTurns: 1, timeCapSeconds: null, maxParallelSessions: 1, hardDollarCap: null, requirePreciseDollarCap: false },
      billedClass: "unknown",
      sessionTurnCount: 1,
    }), /budget_max_turns/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("precise budget cap fails closed when billed usage is unknown", () => {
  const dir = tempDir();
  try {
    assert.throws(() => resolveDispatchProfile({
      agentDataDir: dir,
      alias: "cached-login",
      model: "grok-4.7",
      budget: { maxTurns: null, timeCapSeconds: null, maxParallelSessions: 3, hardDollarCap: 1, requirePreciseDollarCap: true },
      billedClass: "unknown",
    }), /budget_data_unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inherited env does not leak host secrets and profile injection stays process-local", () => {
  const clean = sanitizeAgentEnv({
    PATH: "/usr/bin",
    HOME: "/Users/owner",
    CURSOR_API_KEY: "host-cursor-secret",
    XAI_API_KEY: "xai-secret",
    GROK_BUILD_API_KEY: "build-secret",
  });
  assert.equal(clean.CURSOR_API_KEY, undefined);
  assert.equal(clean.XAI_API_KEY, undefined);
  const injected = injectProfileCredential(clean, "profile-only-secret");
  assert.equal(injected.CURSOR_API_KEY, "profile-only-secret");
  assert.equal(injected.XAI_API_KEY, undefined);
  assert.equal(envContainsSecrets(clean, ["host-cursor-secret", "xai-secret", "build-secret"]), false);
});

test("published status never includes a raw secret and remaining quota stays unknown", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file", AGENTATOR_CREDENTIAL_PROBE: "0", HOME: process.env.HOME, PATH: process.env.PATH };
  try {
    addUserApiKey(dir, "build-user", "gb_test_user_key_9f2a", env);
    const payload = publishPayload(dir, env);
    const encoded = JSON.stringify(payload);
    assert.equal(encoded.includes("gb_test_user_key_9f2a"), false);
    assert.equal(payload.profiles.every((item) => item.remainingQuotaStatus === "unknown"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("remote policy sync disables a local profile and allowlist stays local", () => {
  const dir = tempDir();
  try {
    applyRemotePolicy(dir, [{
      alias: "cached-login",
      enabled: false,
      permittedModels: ["grok-4.7"],
      allowFast: false,
      allowPaidThirdParty: false,
      priority: 10,
      policyGroup: "primary",
    }]);
    const profile = loadProfiles(dir).find((item) => item.alias === "cached-login");
    assert.equal(profile?.enabled, false);
    assert.equal(profile?.health, "disabled");
    assert.deepEqual(profile?.permittedModels, ["grok-4.7"]);
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7" }), /profile_disabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exhausted and unavailable profiles fail closed without switching", () => {
  const dir = tempDir();
  try {
    loadProfiles(dir);
    const profiles = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"));
    profiles.profiles = profiles.profiles.map((item) => item.alias === "cached-login" ? { ...item, health: "exhausted" } : item);
    writeFileSync(join(dir, "profiles.json"), JSON.stringify(profiles));
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7" }), /profile_unavailable/);
    profiles.profiles = profiles.profiles.map((item) => item.alias === "cached-login" ? { ...item, health: "throttled" } : item);
    writeFileSync(join(dir, "profiles.json"), JSON.stringify(profiles));
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7" }), /profile_unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared-pool exhaustion marks sibling aliases and throttle does not rotate", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "pool-a", "gb_pool_a_key_1111", env);
    addUserApiKey(dir, "pool-b", "gb_pool_b_key_2222", env);
    const profiles = loadProfiles(dir);
    for (const profile of profiles) {
      if (profile.alias === "pool-a" || profile.alias === "pool-b") {
        profile.allowanceKnown = true;
        profile.accountAllowanceRef = "allowance:shared";
        profile.health = "ready";
      }
    }
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    markProfileHealth(dir, "pool-a", "exhausted", "quota_exhausted");
    const after = loadProfiles(dir);
    assert.equal(after.find((item) => item.alias === "pool-b")?.health, "exhausted");
    markProfileHealth(dir, "cached-login", "throttled", "rate_throttle", null, new Date(Date.now() + 60_000).toISOString());
    assert.equal(loadProfiles(dir).find((item) => item.alias === "cached-login")?.health, "throttled");
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7" }), /profile_unavailable/);
    markProfileHealth(dir, "cached-login", "throttled", "rate_throttle", null, new Date(Date.now() - 1000).toISOString());
    assert.equal(loadProfiles(dir).find((item) => item.alias === "cached-login")?.health, "ready");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("child dispatch cannot change the session credential profile", async () => {
  const { childCannotChangeProfile } = await import("../dist/credentials/policy.js");
  assert.throws(() => childCannotChangeProfile("cached-login", "other-alias"), /profile_scope/);
  childCannotChangeProfile("cached-login", "cached-login");
});

test("profiles.json stays a private commit path", () => {
  assert.equal(isPrivateCommitPath("profiles.json"), true);
  assert.equal(isPrivateCommitPath("agent-data/profiles.json"), true);
});

test("pnpm credentials CLI uses hidden input and never echoes the secret", () => {
  const dir = tempDir();
  const secret = "gb_cli_hidden_key_44aa";
  try {
    const added = spawnSync("node", ["dist/cli.js", "credentials-add", "cli-user"], {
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
    assert.equal(added.stderr.includes(secret), false);
    assert.match(added.stdout, /added alias cli-user/);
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
    assert.match(listed.stdout, /cli-user/);
    const source = readFileSync(resolve(root, "src/cli.ts"), "utf8");
    assert.match(source, /readHiddenSecret/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
