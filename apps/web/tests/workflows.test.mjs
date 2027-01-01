import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { decodeComposerSelection, encodeComposerSelection, previewWorkflowProgram, validateWorkflowProgram } from "../../../packages/contracts/dist/index.js";
import { defaultParamValues, programHasDeferredBlocks, publishedInputs, validateWorkflowParams } from "../src/features/workflows/params.ts";
import { asProgram, parseWorkflowEditorJson } from "../src/features/workflows/program.ts";
import { previewTableRows, previewTotalLabel, runProgressLabel } from "../src/features/workflows/previewRows.ts";
import {
  allocateBlockId,
  blockIdForIssuePath,
  defaultBlock,
  defaultBlockForInsert,
  deleteBlock,
  findBlockPath,
  insertBlock,
  issuesForBlock,
  moveBlock,
  nativeModeForNewPrompt,
  updateBlock,
  validationPathForBlock,
  variablesAt,
} from "../src/features/workflows/tree.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("composer selection keeps native mode ids distinct from workflow ids", () => {
  const native = encodeComposerSelection({ kind: "native", mode: "agent" });
  const workflow = encodeComposerSelection({
    kind: "workflow",
    definitionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  assert.equal(native, "native:agent");
  assert.equal(workflow, "workflow:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.deepEqual(decodeComposerSelection(native), { kind: "native", mode: "agent" });
  assert.deepEqual(decodeComposerSelection(workflow), {
    kind: "workflow",
    definitionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  assert.deepEqual(decodeComposerSelection("workflow:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:2"), {
    kind: "workflow",
    definitionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  });
  assert.equal(decodeComposerSelection("agent"), null);
});

test("prompt blocks default to agent and copy mode from the previous prompt in the same list", () => {
  const first = defaultBlock("prompt", "p1");
  assert.equal(first.nativeMode, "agent");
  let blocks = [{ ...first, nativeMode: "plan" }];
  assert.equal(nativeModeForNewPrompt(blocks, [], 1), "plan");
  blocks = insertBlock(blocks, [], 1, defaultBlock("approval", "a1"));
  const second = defaultBlockForInsert(blocks, [], 2, "prompt", "p2");
  assert.equal(second.nativeMode, "plan");
  blocks = insertBlock(blocks, [], 2, second);
  assert.equal(nativeModeForNewPrompt(blocks, [], 3), "plan");
});

test("block tree insert, move, and delete work without drag and drop", () => {
  let blocks = [];
  const first = defaultBlock("prompt", allocateBlockId(blocks, "prompt"));
  blocks = insertBlock(blocks, [], 0, first);
  const second = defaultBlock("prompt", allocateBlockId(blocks, "prompt"));
  blocks = insertBlock(blocks, [], 1, second);
  const third = defaultBlock("approval", allocateBlockId(blocks, "approval"));
  blocks = insertBlock(blocks, [], 2, third);
  assert.deepEqual(
    blocks.map((block) => block.id),
    ["p1", "p2", "a1"],
  );
  blocks = moveBlock(blocks, [{ key: "blocks", index: 2 }], -1);
  assert.deepEqual(
    blocks.map((block) => block.id),
    ["p1", "a1", "p2"],
  );
  blocks = updateBlock(blocks, [{ key: "blocks", index: 0 }], { template: "Plan {{userPrompt}}" });
  assert.equal(blocks[0]?.template, "Plan {{userPrompt}}");
  blocks = deleteBlock(blocks, [{ key: "blocks", index: 1 }]);
  assert.deepEqual(
    blocks.map((block) => block.id),
    ["p1", "p2"],
  );
});

test("nested loop and condition editors keep child blocks", () => {
  let blocks = [defaultBlock("for_each", "l1")];
  blocks = insertBlock(blocks, [{ key: "blocks", index: 0 }], 0, defaultBlock("prompt", "p1"));
  blocks = insertBlock(blocks, [], 1, defaultBlock("if", "i1"));
  blocks = insertBlock(blocks, [{ key: "then", index: 1 }], 0, defaultBlock("approval", "a1"));
  blocks = insertBlock(blocks, [{ key: "else", index: 1 }], 0, defaultBlock("discover_files", "d1"));
  blocks = insertBlock(blocks, [], 2, defaultBlock("set_variable", "v1"));
  const program = asProgram({ schemaVersion: 1, name: "Nested", inputs: [], blocks }, "Nested");
  const result = validateWorkflowProgram(program);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(blocks[0]?.blocks?.[0]?.id, "p1");
  assert.equal(blocks[1]?.then?.[0]?.id, "a1");
  assert.equal(blocks[1]?.else?.[0]?.id, "d1");
  const approvalVars = variablesAt(program, [{ key: "then", index: 1 }, { key: "then", index: 0 }]);
  assert.ok(approvalVars.includes("userPrompt"));
  assert.ok(approvalVars.includes("userAttachments"));
  assert.equal(approvalVars.includes("runId"), false);
  assert.equal(approvalVars.includes("sessionId"), false);
  const loopVars = variablesAt(program, [{ key: "blocks", index: 0 }, { key: "blocks", index: 0 }]);
  assert.ok(loopVars.includes("item1"));
  assert.ok(loopVars.includes("item1.relativePath"));
  assert.ok(loopVars.includes("currentItem.relativePath"));
  assert.equal(loopVars.includes("userPrompt.relativePath"), false);
  const discovered = [
    defaultBlock("discover_files", "d1"),
    { ...defaultBlock("for_each", "l2"), items: { var: "files1" }, itemVar: "step", blocks: [defaultBlock("prompt", "p9")] },
  ];
  discovered[0].saveAs = "files1";
  const discoveredProgram = asProgram({ schemaVersion: 1, name: "Discover loop", inputs: [], blocks: discovered }, "Discover loop");
  const discoveredVars = variablesAt(discoveredProgram, [{ key: "blocks", index: 1 }, { key: "blocks", index: 0 }]);
  assert.ok(discoveredVars.includes("step.relativePath"));
  assert.ok(discoveredVars.includes("step.basename"));
  assert.ok(discoveredVars.includes("step.numericIndex"));
  assert.ok(discoveredVars.includes("currentItem.relativePath"));
});

test("workflow parameter form validates required types and defaults", () => {
  const inputs = publishedInputs({
    inputs: [
      { name: "topic", type: "string", required: true },
      { name: "count", type: "number", required: false, default: 2 },
    ],
  });
  const defaults = defaultParamValues(inputs);
  assert.equal(defaults.topic, "");
  assert.equal(defaults.count, "2");
  assert.equal(validateWorkflowParams(inputs, defaults).some((issue) => issue.name === "topic"), true);
  assert.equal(validateWorkflowParams(inputs, { topic: "auth", count: "2" }).length, 0);
  assert.equal(validateWorkflowParams(inputs, { topic: "auth", count: "nope" }).some((issue) => issue.name === "count"), true);
  const requiredDefault = publishedInputs({
    inputs: [{ name: "topic", type: "string", required: true, default: "sample topic" }],
  });
  assert.equal(defaultParamValues(requiredDefault).topic, "sample topic");
  assert.equal(validateWorkflowParams(requiredDefault, { topic: "" }).some((issue) => issue.name === "topic"), true);
});

test("nested canvas paths resolve loop and condition children", () => {
  const blocks = [
    defaultBlock("prompt", "p1"),
    { ...defaultBlock("for_each", "l1"), blocks: [defaultBlock("prompt", "p2")] },
    { ...defaultBlock("if", "i1"), then: [defaultBlock("approval", "a1")], else: [defaultBlock("discover_files", "d1")] },
  ];
  assert.deepEqual(findBlockPath(blocks, "p1"), [{ key: "blocks", index: 0 }]);
  assert.deepEqual(findBlockPath(blocks, "p2"), [
    { key: "blocks", index: 1 },
    { key: "blocks", index: 0 },
  ]);
  assert.deepEqual(findBlockPath(blocks, "a1"), [
    { key: "then", index: 2 },
    { key: "then", index: 0 },
  ]);
  assert.deepEqual(findBlockPath(blocks, "d1"), [
    { key: "else", index: 2 },
    { key: "else", index: 0 },
  ]);
  assert.equal(validationPathForBlock(blocks, "p2"), "blocks[1].blocks[0]");
  assert.equal(validationPathForBlock(blocks, "a1"), "blocks[2].then[0]");
  assert.equal(validationPathForBlock(blocks, "d1"), "blocks[2].else[0]");
  assert.deepEqual(
    issuesForBlock([{ path: "blocks[2].then[0].saveAs" }], validationPathForBlock(blocks, "a1") ?? "").map((issue) => issue.path),
    ["blocks[2].then[0].saveAs"],
  );
  const nestedLoop = [
    {
      ...defaultBlock("for_each", "l2"),
      blocks: [{ ...defaultBlock("if", "i2"), then: [defaultBlock("prompt", "p3")], else: [] }],
    },
  ];
  assert.equal(validationPathForBlock(nestedLoop, "p3"), "blocks[0].blocks[0].then[0]");
  assert.equal(blockIdForIssuePath(blocks, "blocks[2].then[0].saveAs"), "a1");
  assert.equal(blockIdForIssuePath(nestedLoop, "blocks[0].blocks[0].then[0].template"), "p3");
});

test("apply json accepts fenced workflow programs and export wrappers", () => {
  const program = {
    schemaVersion: 1,
    name: "Auto Plan",
    inputs: [],
    blocks: [{ id: "p1", type: "prompt", label: "Prompt", template: "{{userPrompt}}", nativeMode: "plan" }],
  };
  const direct = parseWorkflowEditorJson(JSON.stringify(program), "Untitled workflow");
  assert.equal(direct.ok, true);
  if (direct.ok) assert.equal(direct.program.blocks.length, 1);
  const fenced = parseWorkflowEditorJson(`\`\`\`json\n${JSON.stringify(program, null, 2)}\n\`\`\``, "Untitled workflow");
  assert.equal(fenced.ok, true);
  if (fenced.ok) assert.equal(fenced.program.name, "Auto Plan");
  const wrapped = parseWorkflowEditorJson(JSON.stringify({ schemaVersion: 1, definitionId: "wf", program }), "Untitled workflow");
  assert.equal(wrapped.ok, true);
  if (wrapped.ok) assert.equal(wrapped.program.blocks[0]?.id, "p1");
  const invalid = parseWorkflowEditorJson("```json\n{not json\n```", "Untitled workflow");
  assert.equal(invalid.ok, false);
  const missingBlocks = parseWorkflowEditorJson(JSON.stringify({ schemaVersion: 1, name: "Nope" }), "Untitled workflow");
  assert.equal(missingBlocks.ok, false);
});

test("preview totals stay unknown until loop lengths are known", () => {
  const program = asProgram(
    {
      schemaVersion: 1,
      name: "Loop preview",
      inputs: [{ name: "subplans", type: "array", required: false }],
      blocks: [
        {
          id: "l1",
          type: "for_each",
          label: "For each plan",
          items: { var: "subplans" },
          itemVar: "plan",
          blocks: [{ ...defaultBlock("prompt", "p1"), label: "Review plan", nativeMode: "agent" }],
        },
      ],
    },
    "Loop preview",
  );
  const unknown = previewWorkflowProgram(program);
  assert.equal(unknown.estimate, true);
  assert.equal(unknown.promptCount, null);
  assert.equal(previewTotalLabel(unknown), "Estimated prompts: unknown");
  const unknownRows = previewTableRows(unknown, program, true);
  assert.equal(unknownRows[0]?.prompt, "Loop · subplans × unknown");
  assert.equal(unknownRows[0]?.status, "Dynamic");
  const known = previewWorkflowProgram(program, { subplans: ["a", "b"] });
  assert.equal(known.estimate, false);
  assert.equal(known.promptCount, 2);
  assert.equal(previewTotalLabel(known), "Prompt total: 2");
  const knownRows = previewTableRows(known, program, true);
  assert.equal(knownRows[0]?.prompt, "Loop · subplans × 2");
  assert.equal(knownRows.length, 1);
  assert.equal(runProgressLabel({ completedPromptCount: 1, knownPromptCount: null, promptCountKnown: false }), "1 / unknown");
  assert.equal(runProgressLabel({ completedPromptCount: 2, knownPromptCount: 2, promptCountKnown: true }), "2 / 2");
});

test("insert before places a block at the chosen index", () => {
  let blocks = [defaultBlock("prompt", "p1"), defaultBlock("prompt", "p2")];
  blocks = insertBlock(blocks, [], 1, defaultBlock("approval", "a1"));
  assert.deepEqual(
    blocks.map((block) => block.id),
    ["p1", "a1", "p2"],
  );
});

test("workflow screens and composer expose authoring without simulated execution", async () => {
  const list = await readFile(resolve(root, "src/features/workflows/WorkflowsPage.tsx"), "utf8");
  const editor = await readFile(resolve(root, "src/features/workflows/WorkflowEditorPage.tsx"), "utf8");
  const styles = await readFile(resolve(root, "src/app/styles.css"), "utf8");
  const preview = await readFile(resolve(root, "src/features/workflows/WorkflowPreviewPage.tsx"), "utf8");
  const history = await readFile(resolve(root, "src/features/workflows/WorkflowHistoryPage.tsx"), "utf8");
  const runDetails = await readFile(resolve(root, "src/features/workflows/WorkflowRunDetailsPage.tsx"), "utf8");
  const push = await readFile(resolve(root, "src/features/push/registerPush.ts"), "utf8");
  const blocks = (
    await Promise.all(
      ["src/features/workflows/BlockEditor.tsx", "src/features/workflows/BuilderCanvas.tsx"].map((file) => readFile(resolve(root, file), "utf8")),
    )
  ).join("\n");
  const session = (
    await Promise.all(
      [
        "src/features/sessions/SessionPage.tsx",
        "src/features/sessions/ConversationComposer.tsx",
        "src/features/sessions/ConversationTranscript.tsx",
        "src/features/sessions/PromptQueue.tsx",
        "src/features/sessions/SessionDetails.tsx",
      ].map((file) => readFile(resolve(root, file), "utf8")),
    )
  ).join("\n");
  const app = await readFile(resolve(root, "src/app/App.tsx"), "utf8");
  const client = await readFile(resolve(root, "src/api/client.ts"), "utf8");
  assert.match(list, /Create workflow/);
  assert.match(list, /New workflow/);
  assert.match(list, /Search workflows/);
  assert.equal(list.includes("Default native mode"), false);
  assert.match(list, /nativeMode: "agent"/);
  assert.match(list, /aria-label="Archive"/);
  assert.match(list, /Delete/);
  assert.match(list, /Duplicate/);
  assert.match(list, /workflow-table/);
  assert.match(list, /No workflow definitions yet/);
  assert.match(blocks, /Agent/);
  assert.match(blocks, /workflow-canvas-prompt-preview/);
  assert.match(blocks, /defaultBlockForInsert/);
  assert.match(list, /fetchWorkflowRunPage/);
  assert.match(list, /More/);
  assert.match(list, /Unarchive/);
  assert.equal(list.includes("Quick review"), false);
  assert.equal(list.includes("Release checklist"), false);
  assert.match(editor, /workflow-save-indicator/);
  assert.match(editor, /parseWorkflowEditorJson/);
  assert.match(editor, /workflow-json-status/);
  assert.match(editor, /\[workflow-editor\] apply-json/);
  assert.match(editor, /\[workflow-editor\] save start/);
  assert.match(editor, /Click Apply JSON to update the workflow/);
  assert.match(editor, /void persist\(nextDraft\)/);
  assert.equal(editor.includes("loaded.program ?? loaded.draft"), false);
  assert.match(editor, /Workflow was not saved because validation failed/);
  assert.match(editor, /Loader2/);
  assert.match(editor, /workflow-builder/);
  assert.match(editor, /workflow-inline-title/);
  assert.match(editor, /workflow-inline-description-input/);
  assert.match(editor, /<textarea[\s\S]*workflow-inline-description-input/);
  assert.match(styles, /\.workflow-inline-description-input \{[\s\S]*height: 100px;/);
  assert.match(styles, /\.workflow-inline-description-input \{[\s\S]*width: 100%;/);
  assert.match(editor, /Add input/);
  assert.match(editor, /workflow-editor-actions/);
  assert.match(editor, /Discard unsaved changes/);
  assert.match(editor, /beforeunload/);
  assert.match(editor, /Delete this workflow/);
  assert.match(editor, /WORKFLOW_MAX_NAME/);
  assert.match(editor, /cursorReadyRef/);
  assert.match(blocks, /Add step/);
  assert.match(blocks, /Then/);
  assert.match(blocks, /Else/);
  assert.match(blocks, /Composer 2.5/);
  assert.match(blocks, /validationPathForBlock/);
  assert.match(blocks, /No then steps/);
  assert.match(blocks, /No loop steps yet/);
  assert.match(editor, /Runs/);
  assert.match(editor, /Duplicate/);
  assert.match(editor, /Archive/);
  assert.match(editor, /expectedRevision/);
  assert.match(editor, /another client/);
  assert.match(blocks, /Insert/);
  assert.match(blocks, /Move up/);
  assert.match(blocks, /Delete step/);
  assert.match(blocks, /Add attachment/);
  assert.match(blocks, /Require contiguous numeric indexes/);
  assert.match(blocks, /Bounded expression/);
  assert.match(blocks, /approval/);
  assert.match(blocks, /discover_files/);
  assert.match(blocks, /for_each/);
  assert.match(session, /native:/);
  assert.match(session, /workflow/);
  assert.match(session, /Start workflow/);
  assert.match(session, /workflow prompt/);
  assert.match(session, /block \$\{message\.blockId\}/);
  assert.match(session, /Attachments:/);
  assert.match(session, /entityType === "workflow"/);
  assert.match(session, /chooseSeqRef/);
  assert.match(editor, /Reload workflow/);
  assert.match(list, /No workflow definitions match this search/);
  assert.match(list, /No workflow definitions match this archive filter/);
  assert.match(list, /Delete this workflow/);
  assert.match(list, /matchesQuery/);
  assert.match(session, /current saved workflow/);
  assert.match(session, /cannot start yet/);
  assert.match(session, /Pause waits at the next durable boundary/);
  assert.match(session, /Current block:/);
  assert.match(session, /Known prompt total:/);
  assert.match(session, /Queued manual follow-up/);
  assert.match(session, /Cancel unsent workflow prompts/);
  assert.match(session, /Cancel active turn/);
  assert.match(session, /Cancel unsent leaves an in-flight turn running/);
  assert.match(session, /generated · \{String\(item\.label \?\? item\.blockId\)\}/);
  assert.match(session, /Completed workflow/);
  assert.match(session, /No invented percentage/);
  assert.match(history, /Recent runs/);
  assert.match(client, /\/runs/);
  assert.match(session, /disabled=\{!\["queued", "running", "waiting_interaction"\]\.includes\(session\.workflowRun\.status\)\}/);
  assert.match(session, /disabled=\{session\.workflowRun\.status !== "paused_user"\}/);
  assert.match(session, /Application approval/);
  assert.match(session, /File changed or missing/);
  assert.match(session, /Fail run/);
  assert.match(session, /will not substitute another file/);
  assert.equal(programHasDeferredBlocks({ blocks: [{ id: "p1", type: "prompt" }] }), false);
  assert.equal(programHasDeferredBlocks({ blocks: [{ id: "d1", type: "discover_files" }] }), false);
  assert.equal(programHasDeferredBlocks({ blocks: [{ id: "s1", type: "set_variable", blocks: [{ id: "i1", type: "if" }] }] }), false);
  assert.equal(programHasDeferredBlocks({ blocks: [{ id: "l1", type: "for_each", blocks: [{ id: "p1", type: "prompt" }] }] }), false);
  assert.match(session, /not a native permission/);
  assert.equal(session.includes("workflow_unsupported"), false);
  assert.equal(session.includes("unavailable until the interpreter exists"), false);
  assert.match(app, /WorkflowsPage/);
  assert.match(app, /WorkflowEditorPage/);
  assert.match(app, /WorkflowPreviewPage/);
  assert.match(app, /WorkflowHistoryPage/);
  assert.match(app, /WorkflowRunDetailsPage/);
  assert.match(app, /\/workflows\/:workflowId\/preview/);
  assert.match(app, /\/workflows\/:workflowId\/history/);
  assert.match(app, /\/workflows\/:workflowId\/runs\/:runId/);
  assert.match(push, /workflows/);
  assert.match(client, /\/api\/v1\/workflows/);
  assert.match(client, /IDEMPOTENCY_HEADER/);
  assert.match(client, /createWorkflow/);
  assert.match(client, /validateWorkflow/);
  assert.match(client, /\/api\/v1\/workflows\/validate/);
  assert.match(list, /Review import/);
  assert.match(list, /Save imported workflow/);
  assert.match(editor, /Preview/);
  assert.match(editor, /\/preview/);
  assert.match(editor, /\/history/);
  assert.match(preview, /Preview workflow/);
  assert.match(preview, /Execution preview/);
  assert.match(preview, /Sample inputs/);
  assert.match(preview, /Validate runnable workflow/);
  assert.match(preview, /Sample results JSON/);
  assert.match(preview, /Preview is not a run/);
  assert.match(preview, /Estimated prompts: unknown|previewTotalLabel/);
  assert.match(preview, /Unknown loop totals stay unknown/);
  assert.match(preview, /cursorReadyRef/);
  assert.match(preview, /loadGenRef/);
  assert.match(preview, /\/history/);
  assert.equal(preview.includes("32 estimated"), false);
  assert.equal(preview.includes("Estimated prompts 32"), false);
  assert.match(history, /Recent runs/);
  assert.match(history, /Open conversation/);
  assert.match(history, /program snapshot/);
  assert.match(history, /cursorReadyRef/);
  assert.match(history, /loadGenRef/);
  assert.match(history, /recent-runs/);
  assert.match(runDetails, /Completed prompts/);
  assert.match(runDetails, /Current step/);
  assert.match(runDetails, /Prompt execution history/);
  assert.match(runDetails, /\?block=/);
  assert.match(runDetails, /Open conversation/);
  assert.match(runDetails, /Unknown totals stay unknown/);
  assert.match(runDetails, /No invented percentage is shown/);
  assert.match(runDetails, /Live pause, resume, insert, and cancel stay in the conversation queue/);
  assert.match(runDetails, /does not belong to this workflow/);
  assert.match(runDetails, /fetchAllMessages/);
  assert.match(runDetails, /loadGenRef/);
  assert.equal(runDetails.includes("pauseWorkflowRun"), false);
  assert.equal(runDetails.includes("resumeWorkflowRun"), false);
  assert.equal(runDetails.includes("cancelWorkflowRun"), false);
  assert.match(session, /Open run details/);
  assert.match(editor, />\s*Export\s*</);
  assert.match(editor, /downloadJson/);
  assert.match(list, /Preview is not a run/);
  assert.match(list, /\/preview/);
  assert.match(list, /\/history/);
  assert.match(list, /ImportPreviewSteps/);
  assert.match(blocks, /\["present", "eq", "ne", "gt", "gte", "lt", "lte", "and", "or", "not"\]/);
  assert.match(blocks, /Every N completed iterations/);
  assert.match(blocks, /Insert every-N condition/);
  assert.equal(blocks.includes("Insert before"), false);
  assert.equal(blocks.includes("Insert before type"), false);
  assert.equal(blocks.includes("Step name"), false);
  assert.match(blocks, /Effort/);
  assert.match(blocks, /Fast/);
  assert.match(editor, /workflow-issue-link/);
  assert.match(editor, /focusIssuePath/);
  assert.match(list, /cursorReadyRef/);
  assert.match(session, /stickToBottomRef/);
  assert.match(session, /Next queue page/);
  assert.match(session, /queuePage \+ 1\) \* sequencePageSize/);
  assert.match(blocks, /Choose an array variable/);
  assert.match(blocks, /label="End"/);
  assert.match(blocks, /literal: 1/);
  assert.match(session, /Open plan preview/);
  assert.match(session, /Loading bounded plan preview from the Mac worker/);
  assert.match(session, /Insert prompt while paused/);
  assert.match(session, /item.reason/);
  assert.doesNotMatch(session, /File contents stay on the Mac worker/);
  assert.match(session, /Previous sequence page/);
  assert.match(session, /waiting_dynamic/);
});
