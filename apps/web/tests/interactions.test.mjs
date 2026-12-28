import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  defaultDrafts,
  displayText,
  isSensitivePermission,
  planAnswerBody,
  planPreviewText,
  questionAnswerBody,
  validatePlanDraft,
  validateQuestionDrafts,
  visiblePermissionOptions,
} from "../src/features/interactions/validate.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const multiQuestion = {
  id: "markers",
  question: "Which markers?",
  multiSelect: true,
  required: true,
  allowCustom: true,
  minSelect: 1,
  maxSelect: 2,
  options: [
    { id: "m1", label: "STEP12_M1" },
    { id: "m2", label: "STEP12_M2" },
    { id: "m3", label: "STEP12_M3" },
  ],
};

test("clarification cards submit option ids and keep accepted distinct from acknowledged", async () => {
  const cards = await readFile(resolve(root, "src/features/interactions/InteractionCards.tsx"), "utf8");
  const validate = await readFile(resolve(root, "src/features/interactions/validate.ts"), "utf8");
  const client = await readFile(resolve(root, "src/api/client.ts"), "utf8");
  assert.match(cards, /selectedOptionIds/);
  assert.match(cards, /nativeRequestId/);
  assert.match(cards, /expectedRevision/);
  assert.match(cards, /disabled=\{!pending \|\| submitting\}/);
  assert.match(cards, /Accepted, not yet delivered/);
  assert.match(cards, /Interaction: \{item.id\}/);
  assert.match(cards, /Question id: \{question.id\}/);
  assert.match(cards, /Question batch:/);
  assert.match(cards, /Custom text allowed/);
  assert.match(cards, /Awaiting you/);
  assert.match(cards, /Submit answer/);
  assert.match(cards, /Other — provide a custom answer/);
  assert.match(cards, /Additional context \(optional\)/);
  assert.match(validate, /invalid_cardinality/);
  assert.match(validate, /allowCustom/);
  assert.match(validate, /multiSelect/);
  assert.match(client, /\/api\/v1\/interactions\/\$\{id\}\/answer/);
  assert.match(client, /Idempotency-Key|IDEMPOTENCY_HEADER/);
});

test("permission cards stay distinct and never offer always-approve", async () => {
  const cards = await readFile(resolve(root, "src/features/interactions/InteractionCards.tsx"), "utf8");
  const validate = await readFile(resolve(root, "src/features/interactions/validate.ts"), "utf8");
  assert.match(cards, /card-permission/);
  assert.match(cards, /card-question/);
  assert.match(cards, /Confirm decision/);
  assert.match(cards, /Allow once/);
  assert.match(cards, /The default action is deny/);
  assert.match(cards, /sensitive \? \(deny\?\.optionId \?\? "deny"\)/);
  assert.match(validate, /always/);
  assert.match(validate, /git push --force/);
  assert.equal(cards.includes("always-approve control"), false);
});

test("question validation keeps advertised option ids and custom text rules", () => {
  assert.equal(
    validateQuestionDrafts([multiQuestion], { markers: { selectedOptionIds: ["m1", "m2"], customText: "" } }),
    null,
  );
  assert.equal(
    validateQuestionDrafts([multiQuestion], { markers: { selectedOptionIds: ["m1", "m2", "m3"], customText: "" } }),
    "invalid_cardinality",
  );
  assert.equal(
    validateQuestionDrafts([multiQuestion], { markers: { selectedOptionIds: ["unknown"], customText: "" } }),
    "unknown_option_id",
  );
  assert.equal(
    validateQuestionDrafts(
      [{ ...multiQuestion, allowCustom: false }],
      { markers: { selectedOptionIds: ["m1"], customText: "nope" } },
    ),
    "custom_text_not_allowed",
  );
  const body = questionAnswerBody(
    {
      revision: 3,
      nativeRequestId: "req-1",
      schema: { questions: [multiQuestion] },
    },
    { markers: { selectedOptionIds: ["m1", "m2"], customText: " extra " } },
  );
  assert.deepEqual(body.answers, [
    { questionId: "markers", selectedOptionIds: ["m1", "m2"], customText: "extra" },
  ]);
  assert.equal(body.nativeRequestId, "req-1");
});

test("defaults, sanitizing, and permission policy helpers stay conservative", () => {
  const drafts = defaultDrafts({
    schema: {
      questions: [{ ...multiQuestion, multiSelect: false, defaultOptionId: "m2", allowCustom: false, maxSelect: 1 }],
    },
  });
  assert.deepEqual(drafts.markers.selectedOptionIds, ["m2"]);
  assert.equal(displayText("<b>Ask</b> [label](javascript:alert(1))"), "Ask label");
  assert.equal(displayText("[docs](https://example.test)"), "docs");
  assert.equal(isSensitivePermission({ command: "git push --force origin main" }), true);
  assert.equal(isSensitivePermission({ command: "printf ok > out.txt" }), false);
  assert.equal(isSensitivePermission({ command: "chgrp staff file.txt" }), true);
  assert.deepEqual(
    visiblePermissionOptions([
      { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
      { optionId: "allow-always", kind: "allow_always", name: "Always" },
    ]).map((option) => option.optionId),
    ["allow-once"],
  );
});

test("plan review cards show native preview and keep cancel distinct from approve", async () => {
  const cards = await readFile(resolve(root, "src/features/interactions/InteractionCards.tsx"), "utf8");
  assert.match(cards, /Approve plan/);
  assert.match(cards, /Request changes/);
  assert.match(cards, /Cancel plan/);
  assert.match(cards, /plan-preview/);
  assert.match(cards, /plan-file-row/);
  assert.match(cards, /plan-preview-\$\{item.id\}/);
  assert.match(cards, /\n            Open\n/);
  assert.match(cards, /plan-actions/);
  assert.match(cards, /Supported decisions: approve, request changes with notes, or cancel/);
  assert.match(cards, /Opening this page does not approve the plan/);
  assert.match(cards, /Native session: \{item.nativeSessionId\}/);
  assert.match(cards, /This answer conflicted with the authoritative state/);
  assert.match(cards, /key=\{item\.id\}/);
  assert.match(cards, /\[item\.id, item\.revision\]/);
  assert.match(cards, /disabled=\{submitting \|\| questionInvalid !== null\}/);
  assert.equal(cards.includes("setError(null);\n  }, [item.id, item.revision, item.state]"), false);
  assert.equal(cards.includes("Step 13 review card"), false);
  assert.equal(validatePlanDraft("approved", ""), null);
  assert.equal(validatePlanDraft("request_changes", ""), "feedback_required");
  assert.equal(validatePlanDraft("request_changes", "Add rollback."), null);
  assert.equal(validatePlanDraft("abandoned", ""), null);
  assert.equal(validatePlanDraft("implement_now", ""), "invalid_plan_outcome");
  assert.equal(planPreviewText({ planContent: "<b>Native</b> [plan](javascript:alert(1))" }), "Native plan");
  const body = planAnswerBody({ revision: 2, nativeRequestId: "1" }, "request_changes", "  Add rollback.  ");
  assert.equal(body.outcome, "request_changes");
  assert.equal(body.feedback, "Add rollback.");
  assert.equal(planAnswerBody({ revision: 2, nativeRequestId: "1" }, "abandoned").outcome, "abandoned");
});

test("inbox lists application approvals without submitting them", async () => {
  const inbox = await readFile(resolve(root, "src/features/inbox/InboxPage.tsx"), "utf8");
  assert.match(inbox, /Application approval/);
  assert.match(inbox, /Opening a row never submits an answer/);
  assert.match(inbox, /Requires your response/);
  assert.match(inbox, /Paused & failed/);
  assert.match(inbox, /Recent completions/);
  assert.match(inbox, /Needs attention/);
  assert.match(inbox, /grouped.completion.filter\(\(item\) => item.unread\)/);
  assert.match(inbox, /Open request/);
  assert.match(inbox, /View session/);
  assert.match(inbox, /View summary/);
  assert.match(inbox, /Mark all read/);
  assert.match(inbox, /Mark read/);
  assert.match(inbox, /fetchNotifications\(true\)/);
  assert.match(inbox, /markNotificationRead/);
  assert.match(inbox, /inbox-copy-link/);
  assert.match(inbox, /Item details/);
  assert.match(inbox, /cursorReadyRef/);
  assert.match(inbox, /loadGenRef/);
  assert.equal(inbox.includes("answerInteraction"), false);
});

test("session page shows git receipts and dirty-baseline approval", async () => {
  const page = (
    await Promise.all(
      [
        "src/features/sessions/SessionPage.tsx",
        "src/features/sessions/SessionDetails.tsx",
      ].map((file) => readFile(resolve(root, file), "utf8")),
    )
  ).join("\n");
  assert.match(page, /Git receipts/);
  assert.match(page, /Approve dirty baseline/);
  assert.match(page, /partial_git_failure/);
  assert.match(page, /never stashed, reset, or cleaned automatically/);
  assert.match(page, /repository_lock/);
  assert.match(page, /push_unreconciled/);
  assert.match(page, /default_branch_protected/);
  assert.match(page, /read_only_git_mutation/);
  assert.match(page, /destructive_git_denied/);
  assert.match(page, /plan_review_pending/);
  assert.match(page, /repo.sessionId/);
});
