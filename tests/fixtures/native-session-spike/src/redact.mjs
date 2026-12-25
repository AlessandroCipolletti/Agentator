const SECRET_KEY = /^(api[_-]?key|token|secret|password|authorization|refresh_token|access_token|key)$/i;

export function redact(value) {
  if (value == null) return value;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object") {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? "<redacted>" : redact(child);
    }
    return out;
  }
  return value;
}

export function redactString(text) {
  return String(text)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<redacted-email>")
    .replace(/\b(sk|key|tok)[-_][A-Za-z0-9._-]{8,}\b/g, "<redacted-token>")
    .replace(/\b(cursor|xai)_[A-Za-z0-9._-]{12,}\b/gi, "<redacted-token>");
}

export function summarizeTurn(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  return redact({
    sessionId: parsed.session_id ?? parsed.sessionId ?? null,
    requestId: parsed.request_id ?? parsed.requestId ?? null,
    stopReason: parsed.stopReason ?? null,
    result: typeof parsed.result === "string" ? parsed.result.slice(0, 240) : null,
    usage: parsed.usage ?? null,
    modelUsage: parsed.modelUsage ?? null,
  });
}
