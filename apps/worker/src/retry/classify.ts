export type FailureClass =
  | "transient_transport"
  | "rate_throttle"
  | "quota_exhausted"
  | "auth_failure"
  | "account_restriction"
  | "billing_disabled"
  | "user_budget_stop"
  | "unsupported"
  | "user_denial"
  | "cancelled"
  | "uncertain"
  | "unknown";

export type FailureClassification = {
  class: FailureClass;
  retryable: boolean;
  retryAfterMs: number | null;
  quotaResetAt: string | null;
};

const QUOTA_MARKERS = ["quota_exhausted", "quota exhausted", "allowance exhausted", "usage limit", "usage_limit_exceeded"];
const AUTH_MARKERS = ["unauthorized", "auth_failed", "invalid_auth", "login required", "api_key_not_found"];
const THROTTLE_MARKERS = ["rate_limit", "rate limited", "too many requests", "throttl", "rate_limit_exceeded"];
const ACCOUNT_MARKERS = ["account_restriction", "account restricted", "account suspended", "plan_required", "role_forbidden"];
const BILLING_MARKERS = ["billing_disabled", "billing disabled", "payment required"];
const BUDGET_MARKERS = ["user_budget_stop", "budget_dollar_cap", "budget_data_unavailable", "budget_max_turns", "budget_time_cap"];

export function classifyFailure(input: {
  status?: number | null;
  code?: string | null;
  message?: string | null;
  retryAfter?: string | number | null;
  quotaResetAt?: string | null;
  confirmedQuota?: boolean;
}): FailureClassification {
  const status = typeof input.status === "number" ? input.status : null;
  const text = `${input.code ?? ""} ${input.message ?? ""}`.toLowerCase();
  const retryAfterMs = parseRetryAfter(input.retryAfter);
  const quotaResetAt = confirmedReset(input.quotaResetAt);

  if (text.includes("feature_unavailable")) {
    return { class: "unknown", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (input.confirmedQuota === true || QUOTA_MARKERS.some((marker) => text.includes(marker))) {
    return {
      class: "quota_exhausted",
      retryable: false,
      retryAfterMs: null,
      quotaResetAt,
    };
  }
  if (ACCOUNT_MARKERS.some((marker) => text.includes(marker))) {
    return { class: "account_restriction", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (BILLING_MARKERS.some((marker) => text.includes(marker))) {
    return { class: "billing_disabled", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (BUDGET_MARKERS.some((marker) => text.includes(marker))) {
    return { class: "user_budget_stop", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (status === 401 || status === 403 || AUTH_MARKERS.some((marker) => text.includes(marker))) {
    return { class: "auth_failure", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (status === 429 || THROTTLE_MARKERS.some((marker) => text.includes(marker))) {
    return { class: "rate_throttle", retryable: true, retryAfterMs: retryAfterMs ?? 1000, quotaResetAt: null };
  }
  if (
    status === 503
    || status === 502
    || status === 504
    || text.includes("fetch failed")
    || text.includes("econnreset")
    || text.includes("econnrefused")
    || text.includes("etimedout")
    || text.includes("socket hang up")
    || text.includes("aborted")
    || text.includes("timeout")
  ) {
    return { class: "transient_transport", retryable: true, retryAfterMs: retryAfterMs ?? 500, quotaResetAt: null };
  }
  if (text.includes("unsupported")) {
    return { class: "unsupported", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (text.includes("denied") || text.includes("reject")) {
    return { class: "user_denial", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (text.includes("cancelled")) {
    return { class: "cancelled", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  if (text.includes("uncertain")) {
    return { class: "uncertain", retryable: false, retryAfterMs: null, quotaResetAt: null };
  }
  return { class: "unknown", retryable: false, retryAfterMs: null, quotaResetAt: null };
}

export function nextSafeRetryDelayMs(attempt: number, classification: FailureClassification, random: () => number = Math.random): number | null {
  if (!classification.retryable || classification.class === "quota_exhausted" || classification.class === "auth_failure") {
    return null;
  }
  const base = classification.retryAfterMs ?? Math.min(15000, 400 * 2 ** Math.min(Math.max(attempt, 0), 5));
  return base + Math.floor(random() * 250);
}

export function mayRetryNativeDispatch(classification: FailureClassification, dispatchClass: string): boolean {
  return dispatchClass === "never_started" && classification.class === "transient_transport";
}

function parseRetryAfter(value: string | number | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.min(60000, Math.round(value * (value < 100 ? 1000 : 1)));
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60000, Math.round(seconds * 1000));
  const when = Date.parse(value);
  if (Number.isNaN(when)) return null;
  return Math.min(60000, Math.max(0, when - Date.now()));
}

function confirmedReset(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const when = Date.parse(value);
  return Number.isNaN(when) ? null : new Date(when).toISOString();
}
