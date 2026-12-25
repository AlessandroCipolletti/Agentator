import test from "node:test";
import assert from "node:assert/strict";
import {
  acceptAnswer,
  classifyInteraction,
  correlateRequest,
  validateQuestionAnswer,
} from "../src/interactions.mjs";

test("single-select answer shape is validated", () => {
  const question = {
    id: "readme_note",
    question: "Which note?",
    options: [{ id: "step03_a", label: "Append STEP03_A" }],
    multiSelect: false,
  };
  assert.equal(validateQuestionAnswer(question, { selectedOptionIds: ["step03_a"] }), true);
  assert.throws(() => validateQuestionAnswer(question, { selectedOptionIds: [] }));
});

test("request ids are correlated", () => {
  const correlated = correlateRequest({
    appSessionId: "app-1",
    nativeSessionId: "native-1",
    turnId: "turn-1",
    requestId: "req-1",
  });
  assert.equal(correlated.requestId, "req-1");
});

test("duplicate answers return the accepted response and conflicts fail", () => {
  const store = new Map([["req-1", { state: "pending" }]]);
  const first = acceptAnswer(store, "req-1", { optionId: "allow-once" });
  const duplicate = acceptAnswer(store, "req-1", { optionId: "allow-once" });
  assert.deepEqual(duplicate.acceptedAnswer, first.acceptedAnswer);
  assert.throws(() => acceptAnswer(store, "req-1", { optionId: "reject-once" }));
});

test("stale classification is distinct from a live wait", () => {
  assert.equal(classifyInteraction({ liveProcess: true, answered: false }), "pending");
  assert.equal(classifyInteraction({ liveProcess: false, answered: false }), "stale");
  assert.equal(classifyInteraction({ liveProcess: true, timedOut: true }), "stale");
  const store = new Map([["req-stale", { state: "stale" }]]);
  assert.throws(() => acceptAnswer(store, "req-stale", { optionId: "allow-once" }));
});
