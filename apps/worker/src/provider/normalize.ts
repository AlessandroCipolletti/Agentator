import { DIAGNOSTIC_BOUND, type NormalizedAgentEvent, type TurnOutcome, type UsageReport } from "./types.js";

const SECRET_PATTERNS = [
  /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi,
  /Bearer\s+[A-Za-z0-9._\-]+/g,
  /xai-[A-Za-z0-9]+/g,
  /CURSOR_API_KEY\s*[:=]\s*\S+/gi,
];

export function boundDiagnostic(text: string, secrets: string[] = []): string {
  let clean = text;
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join("[redacted]");
  }
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, "[redacted]");
  }
  if (clean.length <= DIAGNOSTIC_BOUND) return clean;
  return `${clean.slice(0, DIAGNOSTIC_BOUND)}…[truncated ${clean.length - DIAGNOSTIC_BOUND}]`;
}

export function collectAssistantText(updates: unknown[]): string {
  return updates
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      const update = (item as { update?: { sessionUpdate?: unknown; content?: { text?: unknown } } }).update;
      if (update?.sessionUpdate !== "agent_message_chunk") return "";
      return typeof update.content?.text === "string" ? update.content.text : "";
    })
    .join("");
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractUsage(result: unknown, recordedAt = new Date().toISOString()): UsageReport | null {
  if (!result || typeof result !== "object") return null;
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  const usage = meta && typeof meta.usage === "object" && meta.usage !== null ? (meta.usage as Record<string, unknown>) : meta;
  if (!usage) return null;
  const inputTokens = numberOrNull(usage.inputTokens);
  const outputTokens = numberOrNull(usage.outputTokens);
  const cacheReadTokens = numberOrNull(usage.cachedReadTokens ?? usage.cacheReadTokens);
  const cacheCreationTokens = numberOrNull(usage.cacheCreationTokens);
  const reasoningTokens = numberOrNull(usage.reasoningTokens);
  const totalTokens = numberOrNull(usage.totalTokens);
  if (
    inputTokens === null &&
    outputTokens === null &&
    cacheReadTokens === null &&
    cacheCreationTokens === null &&
    reasoningTokens === null &&
    totalTokens === null
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens,
    billedAmount: null,
    source: "acp",
    recordedAt,
  };
}

export function classifyStopReason(stopReason: string | null, extras: { cancelled?: boolean; interaction?: boolean; transportLost?: boolean } = {}): TurnOutcome["status"] {
  if (extras.cancelled || stopReason === "cancelled") return "cancelled";
  if (extras.transportLost) return "uncertain";
  if (extras.interaction && stopReason !== "end_turn") return "uncertain";
  if (stopReason === "end_turn") return "succeeded";
  if (!stopReason || stopReason === "max_turn_requests") return "uncertain";
  return "failed";
}

export function outcomeFromEvents(events: NormalizedAgentEvent[], extras: Partial<TurnOutcome> = {}): TurnOutcome {
  const final = events.find((event) => event.type === "final_response");
  const usage = events.find((event) => event.type === "usage_reported");
  const succeeded = events.some((event) => event.type === "turn_succeeded");
  const cancelled = events.some((event) => event.type === "turn_cancelled");
  const uncertain = events.some((event) => event.type === "turn_uncertain");
  const failed = events.find((event) => event.type === "turn_failed");
  const started = events.find((event) => event.type === "turn_started");
  let status: TurnOutcome["status"] = "failed";
  if (cancelled) status = "cancelled";
  else if (uncertain) status = "uncertain";
  else if (succeeded) status = "succeeded";
  return {
    status,
    events,
    text: final && final.type === "final_response" ? final.text : extras.text ?? null,
    error: failed && failed.type === "turn_failed" ? failed.error : extras.error ?? null,
    stopReason: final && final.type === "final_response" ? final.stopReason : extras.stopReason ?? null,
    usage: usage && usage.type === "usage_reported" ? usage.usage : extras.usage ?? null,
    nativeSessionId: started && started.type === "turn_started" ? started.nativeSessionId : extras.nativeSessionId ?? null,
    diagnostic: extras.diagnostic ?? null,
    retryable: failed && failed.type === "turn_failed" ? failed.retryable : extras.retryable ?? false,
  };
}
