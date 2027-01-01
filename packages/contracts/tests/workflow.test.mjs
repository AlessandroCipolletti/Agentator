import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { previewWorkflowProgram, validateSampleInputs, validateWorkflowProgram } from "../dist/index.js";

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

test("dry-run preview labels unknown loop totals as estimates", async () => {
  const program = await readJson("valid-foreach-sample.json");
  const unknown = previewWorkflowProgram(program);
  assert.equal(unknown.createdRun, false);
  assert.equal(unknown.estimate, true);
  assert.equal(unknown.promptCount, null);
  assert.match(unknown.estimateLabel ?? "", /estimates/);
  const known = previewWorkflowProgram(program, { subplans: ["a", "b"] });
  assert.equal(known.estimate, false);
  assert.equal(known.promptCount, 2);
});

test("sample inputs reject unknown names", async () => {
  const program = await readJson("valid-foreach-sample.json");
  const errors = validateSampleInputs(program, { missing: "x" });
  assert.equal(errors.some((error) => error.code === "unknown_input"), true);
});

test("nested file-ref paths resolve and scalar paths do not", async () => {
  const nested = await readJson("valid-nested.json");
  assert.equal(validateWorkflowProgram(nested).ok, true);
  const bad = await readJson("invalid-nested-path.json");
  const result = validateWorkflowProgram(bad);
  assert.equal(result.ok, false);
  assert.equal(result.errors.some((error) => error.code === "invalid_path"), true);
});

test("sample results can supply a loop length for preview", async () => {
  const program = await readJson("valid-foreach-sample.json");
  const preview = previewWorkflowProgram(program, {}, { subplans: ["a", "b", "c"] });
  assert.equal(preview.estimate, false);
  assert.equal(preview.promptCount, 3);
});

test("run-scoped path templates are accepted", () => {
  const result = validateWorkflowProgram({
    schemaVersion: 1,
    name: "Run scoped plans",
    inputs: [],
    blocks: [
      { id: "p1", type: "prompt", label: "Plan", template: "Plan {{userPrompt}}", nativeMode: "plan", planDirectory: "plans/{{runId}}" },
      { id: "d1", type: "discover_files", root: "primary", glob: "plans/{{runId}}/*.plan.md", saveAs: "plans", runDirectory: "plans/{{runId}}" },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test("unknown path template variables are rejected", () => {
  const result = validateWorkflowProgram({
    schemaVersion: 1,
    name: "Bad path template",
    inputs: [],
    blocks: [{ id: "d1", type: "discover_files", root: "primary", glob: "plans/{{missingRun}}/*.plan.md", saveAs: "plans" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.errors.some((error) => error.path === "blocks[0].glob"), true);
});

test("unbounded discovery globs are rejected", () => {
  const result = validateWorkflowProgram({
    schemaVersion: 1,
    name: "Unbounded discover",
    inputs: [],
    blocks: [{ id: "d1", type: "discover_files", root: "primary", glob: "*", saveAs: "files" }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.errors.some((error) => error.code === "unbounded_glob"), true);
});

test("publish requires approval decisions", () => {
  const program = {
    schemaVersion: 1,
    name: "Approval draft",
    inputs: [],
    blocks: [{ id: "a1", type: "approval", label: "Gate", template: "Approve?" }],
  };
  assert.equal(validateWorkflowProgram(program).ok, true);
  const published = validateWorkflowProgram(program, { publish: true });
  assert.equal(published.ok, false);
  assert.equal(published.errors.some((error) => error.path === "blocks[0].decisions"), true);
});
