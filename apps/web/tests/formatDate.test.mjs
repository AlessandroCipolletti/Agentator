import assert from "node:assert/strict";
import test from "node:test";
import { formatClock, formatDateTime, formatRelativeTime } from "../src/formatDate.ts";

test("UI dates are formatted instead of raw ISO timestamps", () => {
  const iso = "2026-12-31T18:05:00.000Z";
  const formatted = formatDateTime(iso);
  assert.equal(formatted.includes("T18:05"), false);
  assert.equal(formatted.includes("2026-12-31"), false);
  assert.match(formatted, /2026/);
  assert.equal(formatDateTime(null), "never");
  assert.equal(formatDateTime("not-a-date"), "not-a-date");

  const recent = new Date(Date.now() - 5 * 60000).toISOString();
  assert.equal(formatRelativeTime(recent), "5 min ago");

  const old = formatRelativeTime("2026-01-15T18:05:00.000Z");
  assert.equal(old.includes("T18:05"), false);
  assert.match(old, /2026/);

  const clock = formatClock(iso);
  assert.equal(clock.includes("T18:05"), false);
  assert.notEqual(clock, "");
});
