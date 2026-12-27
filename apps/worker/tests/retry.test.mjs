import assert from "node:assert/strict";
import test from "node:test";
import { classifyFailure, mayRetryNativeDispatch, nextSafeRetryDelayMs } from "../dist/retry/classify.js";

test("retry classification keeps throttle, quota, auth, and unknown distinct", () => {
  assert.equal(classifyFailure({ status: 429, retryAfter: 2 }).class, "rate_throttle");
  assert.equal(classifyFailure({ message: "quota_exhausted", confirmedQuota: true, quotaResetAt: "2026-12-27T00:00:00Z" }).class, "quota_exhausted");
  assert.equal(classifyFailure({ message: "quota_exhausted", quotaResetAt: "2026-12-27T00:00:00Z" }).quotaResetAt, "2026-12-27T00:00:00.000Z");
  assert.equal(classifyFailure({ status: 401 }).class, "auth_failure");
  assert.equal(classifyFailure({ message: "account_restriction" }).class, "account_restriction");
  assert.equal(classifyFailure({ message: "billing_disabled" }).class, "billing_disabled");
  assert.equal(classifyFailure({ message: "user_budget_stop" }).class, "user_budget_stop");
  assert.equal(classifyFailure({ code: "RATE_LIMIT_EXCEEDED", status: 429, retryAfter: "12" }).class, "rate_throttle");
  assert.equal(classifyFailure({ code: "USAGE_LIMIT_EXCEEDED" }).class, "quota_exhausted");
  assert.equal(classifyFailure({ code: "UNAUTHORIZED", status: 401 }).class, "auth_failure");
  assert.equal(classifyFailure({ code: "PLAN_REQUIRED", status: 403 }).class, "account_restriction");
  assert.equal(classifyFailure({ code: "FEATURE_UNAVAILABLE", status: 403 }).class, "unknown");
  assert.equal(classifyFailure({ message: "mystery" }).class, "unknown");
  assert.equal(classifyFailure({ message: "mystery" }).retryable, false);
  assert.equal(classifyFailure({ status: 503 }).class, "transient_transport");
  assert.equal(classifyFailure({ message: "fetch failed" }).class, "transient_transport");
  assert.equal(classifyFailure({ message: "The operation was aborted due to timeout" }).class, "transient_transport");
  assert.equal(nextSafeRetryDelayMs(0, classifyFailure({ status: 401 }), () => 0), null);
  assert.equal(mayRetryNativeDispatch(classifyFailure({ status: 503 }), "uncertain"), false);
  assert.equal(mayRetryNativeDispatch(classifyFailure({ status: 503 }), "never_started"), true);
});
