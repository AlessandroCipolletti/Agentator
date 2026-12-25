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
  assert.equal(typeof payload.idempotencyKey, "string");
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
