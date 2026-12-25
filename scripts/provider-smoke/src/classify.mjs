export const HEALTH = [
  "unknown",
  "ready",
  "exhausted",
  "throttled",
  "auth_failed",
  "disabled",
  "unavailable",
];

export function classifyProviderError(payload) {
  const status = numberField(payload, ["status", "statusCode", "httpStatus"]);
  const code = stringField(payload, ["code", "error.code", "errorCode", "protoErrorCode"]).toLowerCase();
  const message = stringField(payload, ["message", "error.message", "error"]);
  const retryAfter = payload?.retryAfter ?? payload?.retryAfterMs ?? payload?.headers?.["retry-after"] ?? payload?.["Retry-After"];
  const haystack = `${code} ${message}`.toLowerCase();

  if (
    code.includes("feature_unavailable") ||
    haystack.includes("feature_unavailable") ||
    haystack.includes("feature unavailable")
  ) {
    return {
      class: "unknown",
      health: "unavailable",
      retryAfter: null,
      note: "Account-gated feature missing is not quota exhaustion and not an auth failure.",
    };
  }
  if (
    code.includes("user_budget_stop") ||
    haystack.includes("user budget stop") ||
    haystack.includes("user_budget_stop")
  ) {
    return {
      class: "user_budget_stop",
      health: "unavailable",
      retryAfter: null,
      note: "Local owner budget stop is distinct from provider quota exhaustion. Do not rotate credentials.",
    };
  }
  if (
    code.includes("usage_limit_exceeded") ||
    haystack.includes("usage_limit_exceeded") ||
    haystack.includes("quota") ||
    haystack.includes("allowance exhausted") ||
    code === "resource_exhausted"
  ) {
    return {
      class: "hard_quota_exhaustion",
      health: "exhausted",
      retryAfter: null,
      note: "Later: pause, preserve queue, no extra-cost fallback by default.",
    };
  }
  if (
    status === 429 ||
    code.includes("rate_limit_exceeded") ||
    haystack.includes("rate limit") ||
    haystack.includes("throttl")
  ) {
    return {
      class: "transient_throttle",
      health: "throttled",
      retryAfter: retryAfter ?? null,
      note: "Do not treat as quota exhaustion. Do not rotate credentials to bypass rate limits.",
    };
  }
  if (
    status === 401 ||
    code.includes("unauthorized") ||
    code.includes("api_key_not_found") ||
    haystack.includes("invalid api key") ||
    haystack.includes("invalid user api key") ||
    haystack.includes("revoked") ||
    haystack.includes("unauthorized") ||
    haystack.includes("billing disabled")
  ) {
    return {
      class: "auth_failure",
      health: haystack.includes("billing disabled") ? "disabled" : "auth_failed",
      retryAfter: null,
      note: "Do not retry a revoked or forbidden credential indefinitely. Do not log the secret.",
    };
  }
  if (
    status === 403 ||
    code.includes("plan_required") ||
    code.includes("role_forbidden") ||
    haystack.includes("account restriction") ||
    haystack.includes("restricted") ||
    haystack.includes("forbidden")
  ) {
    return {
      class: "account_restriction",
      health: "unavailable",
      retryAfter: null,
      note: "Record the restriction. Do not scrape private dashboards.",
    };
  }
  return {
    class: "unknown",
    health: "unknown",
    retryAfter: null,
    note: "Unknown is not presumed quota exhaustion.",
  };
}

export function classifyUsageAmount(amount) {
  if (amount === 0) return "zero";
  if (amount == null) return "unknown";
  if (typeof amount === "string" && amount.toLowerCase() === "pending") return "pending";
  if (typeof amount === "number" && Number.isFinite(amount)) return "reported";
  return "unknown";
}

function numberField(payload, paths) {
  for (const path of paths) {
    const value = readPath(payload, path);
    if (typeof value === "number") return value;
  }
  return undefined;
}

function stringField(payload, paths) {
  const parts = [];
  for (const path of paths) {
    const value = readPath(payload, path);
    if (typeof value === "string") parts.push(value);
  }
  return parts.join(" ");
}

function readPath(payload, path) {
  return path.split(".").reduce((current, key) => current?.[key], payload);
}
