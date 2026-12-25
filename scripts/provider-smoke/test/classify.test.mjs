import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { classifyProviderError, classifyUsageAmount } from "../src/classify.mjs";

const fixtures = JSON.parse(
  await readFile(resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/errors.json"), "utf8"),
);

test("classifies throttle, quota, auth, restriction, and unknown", () => {
  assert.equal(classifyProviderError({ status: 429, message: "rate limited", retryAfter: "12" }).class, "transient_throttle");
  assert.equal(classifyProviderError({ code: "resource_exhausted", message: "allowance exhausted" }).class, "hard_quota_exhaustion");
  assert.equal(classifyProviderError({ status: 401, message: "invalid api key" }).health, "auth_failed");
  assert.equal(classifyProviderError({ message: "billing disabled" }).health, "disabled");
  assert.equal(classifyProviderError({ message: "account restriction" }).class, "account_restriction");
  assert.equal(classifyProviderError({ status: 403, code: "feature_unavailable" }).class, "unknown");
  assert.equal(classifyProviderError({ message: "socket hang up" }).class, "unknown");
  assert.equal(classifyProviderError({ code: "USER_BUDGET_STOP", message: "user budget stop" }).class, "user_budget_stop");
});

test("maps fixture payloads to the required error classes", () => {
  assert.deepEqual(
    fixtures.map((payload) => classifyProviderError(payload).class),
    [
      "transient_throttle",
      "hard_quota_exhaustion",
      "auth_failure",
      "auth_failure",
      "account_restriction",
      "unknown",
      "unknown",
      "user_budget_stop",
    ],
  );
});

test("classifies the live SDK invalid-key payload as auth failure", () => {
  const result = classifyProviderError({
    status: 401,
    code: "error",
    message: "Invalid User API Key",
  });
  assert.equal(result.class, "auth_failure");
  assert.equal(result.health, "auth_failed");
});

test("distinguishes zero, pending, unknown, and reported billed amounts", () => {
  assert.equal(classifyUsageAmount(0), "zero");
  assert.equal(classifyUsageAmount(null), "unknown");
  assert.equal(classifyUsageAmount("pending"), "pending");
  assert.equal(classifyUsageAmount(1.25), "reported");
});
