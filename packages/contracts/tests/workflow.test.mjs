import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateWorkflowProgram } from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureRoot = resolve(root, "fixtures/workflows");

async function readJson(name) {
  return JSON.parse(await readFile(resolve(fixtureRoot, name), "utf8"));
}

test("shared workflow fixtures agree with the TypeScript validator", async () => {
  const index = await readJson("index.json");
  for (const file of index.valid) {
    const result = validateWorkflowProgram(await readJson(file));
    assert.equal(result.ok, true, `${file} should be valid: ${JSON.stringify(result.errors)}`);
  }
  for (const entry of index.invalid) {
    const result = validateWorkflowProgram(await readJson(entry.file));
    assert.equal(result.ok, false, `${entry.file} should be invalid`);
    assert.equal(result.errors.some((error) => error.code === entry.code), true, `${entry.file} should report ${entry.code}`);
  }
});

test("publish rejects an empty draft", () => {
  const result = validateWorkflowProgram({ schemaVersion: 1, inputs: [], blocks: [] }, { publish: true });
  assert.equal(result.ok, false);
  assert.equal(result.errors.some((error) => error.code === "empty_publish"), true);
});
