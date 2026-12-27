import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  HTTP_ERROR_STATUS,
  SCHEMA_VERSION,
  httpStatusFor,
  isApiEnvelope,
  isCursorPage,
  isHealthData,
  isProjectRecord,
  isSessionRecord,
  isTranscriptPage,
  isSessionQueue,
  isMessageAcceptance,
  PROJECT_FIXTURES,
  insertTranscriptAtCursor,
  isAttachmentRecord,
  isTranscriptionJob,
} from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(relativePath) {
  return JSON.parse(await readFile(resolve(root, relativePath), "utf8"));
}

test("accepts the health example envelope", async () => {
  const payload = await readJson("examples/health.ok.json");
  const schema = await readJson("schemas/health.schema.json");
  assert.equal(isApiEnvelope(payload), true);
  assert.equal(payload.schemaVersion, SCHEMA_VERSION);
  assert.equal(isHealthData(payload.data), true);
  for (const key of schema.required) {
    assert.equal(key in payload.data, true);
  }
});

test("accepts the typed error example envelope", async () => {
  const payload = await readJson("examples/error.not-found.json");
  const schema = await readJson("schemas/envelope.schema.json");
  assert.equal(isApiEnvelope(payload), true);
  assert.equal(payload.error.code, "missing");
  for (const key of schema.required) {
    assert.equal(key in payload, true);
  }
});

test("accepts the cursor pagination example", async () => {
  const payload = await readJson("examples/pagination.ok.json");
  assert.equal(isApiEnvelope(payload), true);
  assert.equal(isCursorPage(payload.data), true);
});

test("accepts the mutation guard example", async () => {
  const payload = await readJson("examples/mutation.guard.json");
  const schema = await readJson("schemas/mutation.schema.json");
  for (const key of schema.required) {
    assert.equal(key in payload, true);
  }
  assert.equal(typeof payload.expectedRevision, "number");
  assert.equal("idempotencyKey" in payload, false);
});

test("maps standing HTTP error codes", () => {
  assert.equal(httpStatusFor("invalid"), 400);
  assert.equal(httpStatusFor("auth"), 401);
  assert.equal(httpStatusFor("forbidden"), 403);
  assert.equal(httpStatusFor("missing"), 404);
  assert.equal(httpStatusFor("conflict"), 409);
  assert.equal(httpStatusFor("invalid_workflow"), 422);
  assert.equal(httpStatusFor("throttle"), 429);
  assert.equal(httpStatusFor("temporary"), 503);
  assert.deepEqual(Object.keys(HTTP_ERROR_STATUS), [
    "invalid",
    "auth",
    "forbidden",
    "missing",
    "conflict",
    "invalid_workflow",
    "throttle",
    "temporary",
  ]);
});

test("accepts project and session examples with Project A/B fixtures", async () => {
  const project = await readJson("examples/project.ok.json");
  const session = await readJson("examples/session.ok.json");
  const fixtures = await readJson("examples/project-fixtures.json");
  assert.equal(isApiEnvelope(project), true);
  assert.equal(isProjectRecord(project.data), true);
  assert.equal(isApiEnvelope(session), true);
  assert.equal(isSessionRecord(session.data), true);
  assert.equal(fixtures.projectA.name, PROJECT_FIXTURES.projectA.name);
  assert.equal(fixtures.projectB.roots.length, 3);
  assert.equal(session.data.scopeSnapshot.kind, "project");
  assert.equal(session.data.scopeSnapshot.roots.some((root) => root.relativePath === "."), false);
});

test("rejects an envelope with an unknown error code", () => {
  assert.equal(
    isApiEnvelope({
      ok: false,
      data: null,
      error: { code: "not-a-code", message: "nope", retryable: false, requestId: "req_test" },
      requestId: "req_test",
      schemaVersion: 1,
    }),
    false,
  );
});

test("accepts transcript, queue, and message acceptance shapes", () => {
  assert.equal(isTranscriptPage({ items: [], nextCursor: null, schemaVersion: 1 }), true);
  assert.equal(isSessionQueue({ active: null, pending: [], cancelledUnsent: [], schemaVersion: 1 }), true);
  assert.equal(isMessageAcceptance({ message: { id: "m" }, turn: { id: "t" } }), true);
});

test("inserts a transcript at the saved cursor and refuses a stale draft revision", () => {
  const inserted = insertTranscriptAtCursor({
    draft: "Hello world",
    transcript: "there",
    cursorStart: 5,
    cursorEnd: 5,
    savedRevision: 2,
    currentRevision: 2,
  });
  assert.equal(inserted.conflict, false);
  assert.equal(inserted.text, "Hellothere world");
  const stale = insertTranscriptAtCursor({
    draft: "Hello world!",
    transcript: "there",
    cursorStart: 5,
    cursorEnd: 5,
    savedRevision: 2,
    currentRevision: 3,
  });
  assert.equal(stale.conflict, true);
  assert.equal(stale.text, "Hello world!");
  const appended = insertTranscriptAtCursor({
    draft: "Hello world!",
    transcript: "there",
    cursorStart: 5,
    cursorEnd: 5,
    savedRevision: 2,
    currentRevision: 3,
    mode: "append",
  });
  assert.equal(appended.text, "Hello world! there");
  assert.equal(isAttachmentRecord({
    id: "a",
    displayName: "notes.md",
    byteSize: 4,
    schemaVersion: 1,
  }), true);
  assert.equal(isTranscriptionJob({
    id: "j",
    status: "queued",
    sentToAgent: false,
    schemaVersion: 1,
  }), true);
});

test("rejects an envelope without a request id", () => {
  assert.equal(
    isApiEnvelope({
      ok: true,
      data: {},
      error: null,
      schemaVersion: 1,
    }),
    false,
  );
});
