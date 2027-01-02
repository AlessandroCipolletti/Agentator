import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { addUserApiKey, applyRemotePolicy, listAliases, loadProfileSecret, loadProfiles, markProfileHealth, removeProfile, replaceUserApiKey } from "../dist/credentials/store.js";
import { commandDispatchAlias, resolveDispatchProfile, selectDispatchAlias } from "../dist/credentials/policy.js";
import { isPrivateCommitPath } from "../dist/git/policy.js";
import { maskSecret } from "../dist/credentials/mask.js";
import { envContainsSecrets, injectProfileCredential, sanitizeAgentEnv } from "../dist/security/env.js";
import { publishPayload } from "../dist/credentials/status.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function tempDir() {
  return mkdtempSync(join(tmpdir(), "agentator-cred-"));
}

function writeFakeGrok(dir) {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const grok = join(binDir, "grok");
  writeFileSync(grok, `#!/usr/bin/env node
const args = process.argv.slice(2);
const key = process.env.XAI_API_KEY || "";
if (args[0] === "whoami") {
  if (key) {
    process.stdout.write(JSON.stringify({ isAuthenticated: false, message: "Not logged in" }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ isAuthenticated: true, userInfo: { userId: "cached-user" } }));
  process.exit(0);
}
if (args[0] === "models") {
  if (!key) {
    process.stdout.write("You are logged in with cursor.com.\\n\\nAvailable models:\\n  * grok-4.7 (default)\\n");
    process.exit(0);
  }
  if (key.includes("failauth")) {
    process.stdout.write("You are using XAI_API_KEY.\\n\\nAvailable models:\\n  * default (default)\\n");
    process.exit(0);
  }
  process.stdout.write("You are using XAI_API_KEY.\\n\\nAvailable models:\\n  * grok-4.6 (default)\\n  - grok-4.7\\n");
  process.exit(0);
}
if (args[0] === "usage") {
  if (key.includes("failusage")) process.exit(1);
  const resetsAt = key.includes("noreset")
    ? undefined
    : key.endsWith("1111")
      ? "2027-01-08T10:00:00.000Z"
      : key.endsWith("2222")
        ? "2027-01-15T10:00:00.000Z"
        : "2027-01-03T10:00:00.000Z";
  process.stdout.write(JSON.stringify({
    plan: "test",
    period: "weekly",
    usedPercent: 10,
    ...(resetsAt ? { resetsAt } : {}),
    payAsYouGo: { mode: "off", usedCents: 0 },
  }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(grok, 0o755);
  return grok;
}

function probeEnv(dir, grok) {
  return {
    AGENTATOR_CREDENTIAL_STORE: "file",
    AGENTATOR_CREDENTIAL_PROBE: "1",
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    GROK_BIN: grok,
  };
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

test("xAI API keys are accepted and disabled profiles fail closed", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "xai-user", "xai-inference-key", env);
    assert.equal(listAliases(dir).some((item) => item.alias === "xai-user"), true);
    addUserApiKey(dir, "build-user", "gb_test_user_key_9f2a", env);
    const profiles = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"));
    profiles.profiles = profiles.profiles.map((item) => item.alias === "cached-login" ? { ...item, enabled: false, health: "disabled" } : item);
    writeFileSync(join(dir, "profiles.json"), JSON.stringify(profiles));
    const selected = resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7", env });
    assert.equal(selected.profile.alias, "build-user");
    assert.equal(selected.identityRef, "build-user");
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
  assert.equal(injected.XAI_API_KEY, "profile-only-secret");
  assert.equal(injected.CURSOR_API_KEY, undefined);
  assert.equal(typeof injected.GROK_AUTH_PATH, "string");
  assert.equal(injected.GROK_AUTH_PATH.includes("agentator-no-cached-login.json"), true);
  assert.equal(envContainsSecrets(clean, ["host-cursor-secret", "xai-secret", "build-secret"]), false);
});

test("published status never includes a raw secret and remaining quota stays unknown", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = { ...probeEnv(dir, grok), AGENTATOR_CREDENTIAL_PROBE: "0" };
    addUserApiKey(dir, "build-user", "gb_test_user_key_9f2a", env);
    const payload = publishPayload(dir, env);
    const encoded = JSON.stringify(payload);
    assert.equal(encoded.includes("gb_test_user_key_9f2a"), false);
    assert.equal(payload.profiles.every((item) => item.remainingQuotaStatus === "unknown"), true);
    const apiKey = payload.profiles.find((item) => item.alias === "build-user");
    assert.equal(apiKey?.resetAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("add with a name and priority persists both and list shows priority", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    const profile = addUserApiKey(dir, "work-key", "gb_test_user_key_9f2a", env, 1);
    assert.equal(profile.alias, "work-key");
    assert.equal(profile.priority, 1);
    const listed = listAliases(dir).find((item) => item.alias === "work-key");
    assert.equal(listed?.priority, 1);
    const stored = JSON.parse(readFileSync(join(dir, "profiles.json"), "utf8"));
    assert.equal(stored.profiles.find((item) => item.alias === "work-key")?.priority, 1);
    assert.equal(JSON.stringify(stored).includes("gb_test_user_key_9f2a"), false);
    assert.throws(() => addUserApiKey(dir, "cached-login", "gb_other_key_0001", env, 2), /invalid_alias/);
    assert.throws(() => addUserApiKey(dir, "bad-priority", "gb_other_key_0002", env, 0), /invalid_priority/);
    const fallback = addUserApiKey(dir, "default-key", "gb_test_user_key_0003", env);
    assert.equal(fallback.priority, 100);
    assert.equal((statSync(join(dir, "profiles.json")).mode & 0o777), 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two API keys publish two different reset times from their own usage probes", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = probeEnv(dir, grok);
    addUserApiKey(dir, "key-one", "gb_pool_a_key_1111", env, 1);
    addUserApiKey(dir, "key-two", "gb_pool_b_key_2222", env, 2);
    const payload = publishPayload(dir, env);
    const cached = payload.profiles.find((item) => item.alias === "cached-login");
    const first = payload.profiles.find((item) => item.alias === "key-one");
    const second = payload.profiles.find((item) => item.alias === "key-two");
    assert.equal(cached?.resetAt, "2027-01-03T10:00:00.000Z");
    assert.equal(first?.resetAt, "2027-01-08T10:00:00.000Z");
    assert.equal(second?.resetAt, "2027-01-15T10:00:00.000Z");
    assert.equal(first?.priority, 1);
    assert.equal(second?.priority, 2);
    assert.equal(JSON.stringify(payload).includes("gb_pool_a_key_1111"), false);
    assert.equal(JSON.stringify(payload).includes("gb_pool_b_key_2222"), false);
    assert.equal(payload.profiles.every((item) => item.remainingQuotaStatus === "unknown"), true);
    assert.equal(first?.health, "ready");
    assert.equal(second?.health, "ready");
    const listed = listAliases(dir).find((item) => item.alias === "key-one");
    assert.equal(listed?.resetAt, "2027-01-08T10:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed per-key usage probe does not copy another key reset time", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = probeEnv(dir, grok);
    addUserApiKey(dir, "key-one", "gb_pool_a_key_1111", env, 1);
    addUserApiKey(dir, "key-fail", "gb_failusage_key_3333", env, 2);
    const payload = publishPayload(dir, env);
    const first = payload.profiles.find((item) => item.alias === "key-one");
    const failed = payload.profiles.find((item) => item.alias === "key-fail");
    const cached = payload.profiles.find((item) => item.alias === "cached-login");
    assert.equal(first?.resetAt, "2027-01-08T10:00:00.000Z");
    assert.equal(failed?.resetAt, null);
    assert.notEqual(failed?.resetAt, first?.resetAt);
    assert.notEqual(failed?.resetAt, cached?.resetAt);
    const stored = readFileSync(join(dir, "profiles.json"), "utf8");
    assert.equal(stored.includes("gb_failusage_key_3333"), false);

    const profiles = loadProfiles(dir);
    const failedProfile = profiles.find((item) => item.alias === "key-fail");
    failedProfile.resetAt = "2027-01-20T10:00:00.000Z";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    const again = publishPayload(dir, env);
    assert.equal(again.profiles.find((item) => item.alias === "key-fail")?.resetAt, "2027-01-20T10:00:00.000Z");
    assert.equal(again.profiles.find((item) => item.alias === "key-one")?.resetAt, "2027-01-08T10:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a successful usage probe without a reset time keeps the previous confirmed reset", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = probeEnv(dir, grok);
    addUserApiKey(dir, "key-keep", "gb_noreset_key_4444", env, 1);
    const profiles = loadProfiles(dir);
    const profile = profiles.find((item) => item.alias === "key-keep");
    profile.resetAt = "2027-01-20T10:00:00.000Z";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    const payload = publishPayload(dir, env);
    assert.equal(payload.profiles.find((item) => item.alias === "key-keep")?.resetAt, "2027-01-20T10:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("API key health uses grok models because whoami stays unauthenticated for XAI_API_KEY", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = probeEnv(dir, grok);
    addUserApiKey(dir, "live-key", "gb_pool_a_key_1111", env, 1);
    addUserApiKey(dir, "bad-key", "gb_failauth_key_5555", env, 2);
    const payload = publishPayload(dir, env);
    assert.equal(payload.profiles.find((item) => item.alias === "live-key")?.health, "ready");
    assert.equal(payload.profiles.find((item) => item.alias === "bad-key")?.health, "auth_failed");
    assert.equal(payload.profiles.find((item) => item.alias === "cached-login")?.health, "ready");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh keeps an exhausted key exhausted until its confirmed reset", () => {
  const dir = tempDir();
  try {
    const grok = writeFakeGrok(dir);
    const env = probeEnv(dir, grok);
    addUserApiKey(dir, "key-one", "gb_pool_a_key_1111", env, 1);
    publishPayload(dir, env);
    markProfileHealth(dir, "key-one", "exhausted", "quota_exhausted", "2027-01-08T10:00:00.000Z");
    const payload = publishPayload(dir, env);
    const profile = payload.profiles.find((item) => item.alias === "key-one");
    assert.equal(profile?.health, "exhausted");
    assert.equal(profile?.resetAt, "2027-01-08T10:00:00.000Z");
    assert.equal(profile?.blockedReason, "quota_exhausted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replacing a key clears the previous secret reset time", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "work-key", "gb_test_user_key_9f2a", env, 1);
    const profiles = loadProfiles(dir);
    const profile = profiles.find((item) => item.alias === "work-key");
    profile.resetAt = "2027-01-08T10:00:00.000Z";
    profile.allowanceKnown = true;
    profile.accountAllowanceRef = "allowance:old";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    const replaced = replaceUserApiKey(dir, "work-key", "gb_replaced_user_key_0004", env);
    assert.equal(replaced.priority, 1);
    assert.equal(replaced.resetAt, null);
    assert.equal(replaced.allowanceKnown, false);
    assert.equal(replaced.maskedIdentifier, "****0004");
    removeProfile(dir, "work-key", env);
    assert.equal(listAliases(dir).some((item) => item.alias === "work-key"), false);
    assert.throws(() => removeProfile(dir, "cached-login", env), /cached_login_required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an exhausted key becomes ready locally after its confirmed reset time", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "work-key", "gb_test_user_key_9f2a", env, 1);
    const profiles = loadProfiles(dir);
    const profile = profiles.find((item) => item.alias === "work-key");
    profile.health = "exhausted";
    profile.blockedReason = "quota_exhausted";
    profile.retryOnConfirmedReset = false;
    profile.resetAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    const restored = loadProfiles(dir).find((item) => item.alias === "work-key");
    assert.equal(restored?.health, "ready");
    assert.equal(restored?.blockedReason, null);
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
    markProfileHealth(dir, "pool-a", "ready", null);
    const restored = loadProfiles(dir);
    assert.equal(restored.find((item) => item.alias === "pool-a")?.health, "ready");
    assert.equal(restored.find((item) => item.alias === "pool-b")?.health, "ready");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic dispatch selects the highest-priority available API key", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    assert.equal(selectDispatchAlias(dir), "cached-login");
    const exhaustedCached = loadProfiles(dir);
    const cached = exhaustedCached.find((item) => item.alias === "cached-login");
    cached.health = "exhausted";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: exhaustedCached }, null, 2)}\n`);
    assert.throws(() => selectDispatchAlias(dir), /profile_unavailable/);
    cached.health = "ready";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: exhaustedCached }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "cached-login");
    addUserApiKey(dir, "backup-key", "gb_pool_b_key_2222", env, 2);
    addUserApiKey(dir, "work-key", "gb_pool_a_key_1111", env, 1);
    const profiles = loadProfiles(dir);
    for (const profile of profiles) {
      if (profile.method === "user_api_key") profile.health = "ready";
    }
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "work-key");
    assert.equal(commandDispatchAlias(dir, undefined), "work-key");
    assert.equal(commandDispatchAlias(dir, "backup-key"), "backup-key");
    assert.equal(commandDispatchAlias(dir, "cached-login"), "work-key");
    const selected = resolveDispatchProfile({ agentDataDir: dir, model: "grok-4.7", env });
    assert.equal(selected.profile.alias, "work-key");
    const after = loadProfiles(dir);
    const work = after.find((item) => item.alias === "work-key");
    work.health = "exhausted";
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: after }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "backup-key");
    const disabled = loadProfiles(dir);
    for (const profile of disabled) {
      if (profile.method === "user_api_key") {
        profile.enabled = false;
        profile.health = "disabled";
      }
    }
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: disabled }, null, 2)}\n`);
    assert.throws(() => selectDispatchAlias(dir), /profile_unavailable/);
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, model: "grok-4.7", env }), /profile_unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared-pool exhaustion makes both aliases unavailable for automatic dispatch", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "pool-a", "gb_pool_a_key_1111", env, 1);
    addUserApiKey(dir, "pool-b", "gb_pool_b_key_2222", env, 2);
    const profiles = loadProfiles(dir);
    for (const profile of profiles) {
      if (profile.alias === "pool-a" || profile.alias === "pool-b") {
        profile.allowanceKnown = true;
        profile.accountAllowanceRef = "allowance:shared";
        profile.health = profile.alias === "pool-a" ? "exhausted" : "ready";
      }
    }
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    assert.throws(() => selectDispatchAlias(dir), /profile_unavailable/);
    assert.throws(() => resolveDispatchProfile({ agentDataDir: dir, alias: "pool-b", model: "grok-4.7", env }), /profile_unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic dispatch skips throttled and auth_failed keys and breaks priority ties by alias", () => {
  const dir = tempDir();
  const env = { AGENTATOR_CREDENTIAL_STORE: "file" };
  try {
    addUserApiKey(dir, "tie-b", "gb_pool_b_key_2222", env, 3);
    addUserApiKey(dir, "tie-a", "gb_pool_a_key_1111", env, 3);
    addUserApiKey(dir, "work-key", "gb_pool_c_key_3333", env, 1);
    const profiles = loadProfiles(dir);
    for (const profile of profiles) {
      if (profile.method === "user_api_key") profile.health = "ready";
    }
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "work-key");
    const throttled = loadProfiles(dir);
    const work = throttled.find((item) => item.alias === "work-key");
    work.health = "throttled";
    work.throttleUntil = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: throttled }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "tie-a");
    const failed = loadProfiles(dir);
    const failedWork = failed.find((item) => item.alias === "work-key");
    failedWork.health = "auth_failed";
    failedWork.throttleUntil = null;
    writeFileSync(join(dir, "profiles.json"), `${JSON.stringify({ profiles: failed }, null, 2)}\n`);
    assert.equal(selectDispatchAlias(dir), "tie-a");
    const remapped = resolveDispatchProfile({ agentDataDir: dir, alias: "cached-login", model: "grok-4.7", env });
    assert.equal(remapped.profile.alias, "tie-a");
    assert.equal(remapped.identityRef, "tie-a");
    assert.equal(commandDispatchAlias(dir, "cached-login"), "tie-a");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("child dispatch cannot change the session credential profile", async () => {
  const { childCannotChangeProfile } = await import("../dist/credentials/policy.js");
  childCannotChangeProfile("cached-login", "other-alias");
  childCannotChangeProfile("cached-login", "cached-login");
  assert.throws(() => childCannotChangeProfile("cached-login", "NOT VALID"), /invalid_profile/);
});

test("profiles.json stays a private commit path", () => {
  assert.equal(isPrivateCommitPath("profiles.json"), true);
  assert.equal(isPrivateCommitPath("agent-data/profiles.json"), true);
});

test("pnpm credentials CLI uses hidden input and never echoes the secret", () => {
  const dir = tempDir();
  const secret = "gb_cli_hidden_key_44aa";
  try {
    const added = spawnSync("node", ["dist/cli.js", "credentials-add", "cli-user", "1"], {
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
    assert.match(added.stdout, /priority 1/);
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
    assert.match(listed.stdout, /\t1\t/);
    const source = readFileSync(resolve(root, "src/cli.ts"), "utf8");
    const hidden = readFileSync(resolve(root, "src/credentials/hidden.ts"), "utf8");
    assert.match(source, /readHiddenSecret/);
    assert.match(source, /Cmd\+V/);
    assert.match(hidden, /\\u001b\[200~/);
    assert.match(hidden, /ENABLE_BRACKETED_PASTE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
