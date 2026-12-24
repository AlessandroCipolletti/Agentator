import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "../src/redact.mjs";

test("redacts emails, token-like strings, and secret object keys", () => {
  const result = redact({
    email: "owner@example.com",
    apiKey: "cursor_live_abcdefghijklmnopqrstuvwxyz",
    nested: { refresh_token: "abc", note: "key_abcdefghijklmnopqrstuvwxyz" },
  });
  assert.equal(result.email, "<redacted-email>");
  assert.equal(result.apiKey, "<redacted>");
  assert.equal(result.nested.refresh_token, "<redacted>");
  assert.equal(result.nested.note, "<redacted-token>");
});

test("keeps usage token counts visible", () => {
  const result = redact({ input_tokens: 18710, outputTokens: 36, totalTokens: 18746 });
  assert.equal(result.input_tokens, 18710);
  assert.equal(result.outputTokens, 36);
  assert.equal(result.totalTokens, 18746);
});
