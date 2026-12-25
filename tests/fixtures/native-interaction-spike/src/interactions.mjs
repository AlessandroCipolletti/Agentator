export const INTERACTION_STATES = ["pending", "answered", "delivering", "acknowledged", "stale", "cancelled"];

export function classifyInteraction({ liveProcess, answered, providerAccepted, timedOut, restarted }) {
  if (restarted || timedOut || !liveProcess) return "stale";
  if (answered && providerAccepted) return "acknowledged";
  if (answered) return "answered";
  return "pending";
}

export function validateQuestionAnswer(question, answer) {
  if (!question?.id && !question?.question) {
    throw new Error("question is missing a native identifier");
  }
  const multi = question.multiSelect === true || question.allowMultiple === true;
  const selected = Array.isArray(answer?.selectedOptionIds)
    ? answer.selectedOptionIds
    : Array.isArray(answer?.labels)
      ? answer.labels
      : [];
  if (!multi && selected.length !== 1 && !answer?.customText) {
    throw new Error("single-select question requires exactly one option or custom text");
  }
  if (multi && selected.length < 1 && !answer?.customText) {
    throw new Error("multi-select question requires at least one option or custom text");
  }
  const optionIds = new Set((question.options ?? []).map((option) => option.id ?? option.label));
  for (const value of selected) {
    if (optionIds.size > 0 && !optionIds.has(value) && !answer?.customText) {
      throw new Error(`unknown option ${value}`);
    }
  }
  return true;
}

export function correlateRequest({ appSessionId, nativeSessionId, turnId, requestId }) {
  if (!appSessionId || !nativeSessionId || !requestId) {
    throw new Error("interaction correlation requires app, native, and provider request ids");
  }
  return { appSessionId, nativeSessionId, turnId: turnId ?? null, requestId };
}

export function acceptAnswer(store, requestId, answer) {
  const current = store.get(requestId);
  if (!current) throw new Error("unknown request");
  if (current.state === "stale" || current.state === "cancelled") {
    throw new Error("stale or cancelled request cannot accept an answer");
  }
  if (current.acceptedAnswer) {
    const same = JSON.stringify(current.acceptedAnswer) === JSON.stringify(answer);
    if (!same) throw new Error("conflicting answer rejected");
    return current;
  }
  const next = { ...current, acceptedAnswer: answer, state: "answered" };
  store.set(requestId, next);
  return next;
}
