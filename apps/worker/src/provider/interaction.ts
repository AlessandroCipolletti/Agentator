export type InteractionKind = "question" | "permission" | "plan_review";

export type BoundQuestion = {
  id: string;
  question: string;
  explanation: string;
  multiSelect: boolean;
  required: boolean;
  allowCustom: boolean;
  minSelect: number;
  maxSelect: number;
  defaultOptionId: string;
  options: Array<{ id: string; label: string; description: string }>;
};

export type BoundPermissionOption = {
  optionId: string;
  kind: string;
  name: string;
};

export type InteractionSchema = Record<string, unknown>;

const MAX_QUESTIONS = 20;
const MAX_OPTIONS = 20;
const MAX_TEXT = 2000;
const MAX_PLAN = 24000;

export function clip(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text.length <= max ? text : text.slice(0, max);
}

export function clipPlan(value: unknown, maxBytes: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value);
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0) {
    const slice = buf.subarray(0, end);
    if (Buffer.from(slice.toString("utf8"), "utf8").equals(slice)) {
      return slice.toString("utf8");
    }
    end -= 1;
  }
  return "";
}

export function boundInteractionSchema(kind: string, params: Record<string, unknown> | undefined): InteractionSchema {
  const input = params ?? {};
  if (kind === "question") {
    const questions = Array.isArray(input.questions) ? input.questions.slice(0, MAX_QUESTIONS) : [];
    return {
      questions: questions.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const question = item as Record<string, unknown>;
        const options = Array.isArray(question.options) ? question.options.slice(0, MAX_OPTIONS) : [];
        const boundedOptions = options.flatMap((option) => {
          if (!option || typeof option !== "object") return [];
          const row = option as Record<string, unknown>;
          const id = clip(row.id ?? row.optionId ?? row.label, 64);
          const label = clip(row.label ?? row.name ?? id, 191);
          if (id === "" && label === "") return [];
          return [{ id: id || label, label: label || id, description: clip(row.description, 500) }];
        });
        const id = clip(question.id ?? question.question, 191);
        const text = clip(question.question ?? question.text ?? id, MAX_TEXT);
        if (id === "" && text === "") return [];
        const multiSelect = question.multiSelect === true || question.allowMultiple === true;
        return [{
          id: id || text,
          question: text || id,
          explanation: clip(question.explanation ?? question.description, 500),
          multiSelect,
          required: question.required !== false,
          allowCustom: question.allowCustom === true || boundedOptions.length === 0,
          minSelect: Math.max(0, Number(question.minSelect ?? 1) || 1),
          maxSelect: Math.max(1, Number(question.maxSelect ?? (multiSelect ? Math.max(1, boundedOptions.length) : 1)) || 1),
          defaultOptionId: clip(question.defaultOptionId ?? question.default, 64),
          options: boundedOptions,
        } satisfies BoundQuestion];
      }),
    };
  }
  if (kind === "permission") {
    const toolCall = input.toolCall && typeof input.toolCall === "object" ? (input.toolCall as Record<string, unknown>) : {};
    const rawInput = toolCall.rawInput && typeof toolCall.rawInput === "object" ? (toolCall.rawInput as Record<string, unknown>) : {};
    const options = Array.isArray(input.options) ? input.options.slice(0, MAX_OPTIONS) : [];
    return {
      action: clip(input.title ?? toolCall.title ?? toolCall.kind ?? "permission", 191),
      tool: clip(toolCall.kind ?? toolCall.title ?? input.tool ?? "", 191),
      path: clip(rawInput.path ?? input.path ?? "", 500),
      command: clip(rawInput.command ?? input.command ?? "", 500),
      reason: clip(input.reason ?? toolCall.title ?? "", 500),
      options: options.flatMap((option) => {
        if (!option || typeof option !== "object") return [];
        const row = option as Record<string, unknown>;
        const optionId = clip(row.optionId ?? row.id, 64);
        if (optionId === "") return [];
        return [{
          optionId,
          kind: clip(row.kind, 64),
          name: clip(row.name ?? row.label ?? optionId, 191),
        } satisfies BoundPermissionOption];
      }),
    };
  }
  const rawPlan = typeof input.planContent === "string" || typeof input.planContent === "number"
    ? String(input.planContent)
    : typeof input.preview === "string" || typeof input.preview === "number"
      ? String(input.preview)
      : "";
  const planContent = clipPlan(rawPlan, MAX_PLAN);
  return {
    title: clip(input.title ?? "Plan review", 191),
    planName: clip(input.name ?? input.planName ?? "", 191),
    planContent,
    preview: planContent,
    previewTruncated: input.previewTruncated === true || Buffer.byteLength(rawPlan) > MAX_PLAN,
    artifact: boundPlanArtifact(input.artifact),
    outcomes: ["approved", "request_changes", "abandoned", "cancelled"],
  };
}

export function boundPlanArtifact(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const artifact = value as Record<string, unknown>;
  const relativePath = clip(artifact.relativePath, 500);
  const contentHash = clip(artifact.contentHash, 64).toLowerCase();
  if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\\") || relativePath.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  if (contentHash !== "" && !/^[a-f0-9]{64}$/.test(contentHash)) return null;
  return {
    rootId: clip(artifact.rootId, 64),
    relativePath,
    contentHash,
    size: Math.max(0, Number(artifact.size ?? 0) || 0),
  };
}

export function nativeInteractionResult(
  kind: string,
  method: string,
  schema: InteractionSchema,
  answer: Record<string, unknown>,
): unknown {
  if (kind === "permission") {
    const optionId = typeof answer.optionId === "string" ? answer.optionId : "";
    const decision = typeof answer.decision === "string" ? answer.decision : "";
    if (decision === "deny" || optionId.includes("reject")) {
      const options = Array.isArray(schema.options) ? schema.options : [];
      const reject = options.find((option) => {
        if (!option || typeof option !== "object") return false;
        const row = option as Record<string, unknown>;
        return row.optionId === optionId || String(row.kind ?? "").includes("reject");
      }) as Record<string, unknown> | undefined;
      const selected = typeof reject?.optionId === "string" ? reject.optionId : optionId;
      if (selected !== "") {
        return { outcome: { outcome: "selected", optionId: selected } };
      }
      return { outcome: { outcome: "cancelled" } };
    }
    return { outcome: { outcome: "selected", optionId: optionId || "allow-once" } };
  }
  if (kind === "plan_review") {
    const outcome = typeof answer.outcome === "string" ? answer.outcome : "abandoned";
    if (outcome === "request_changes") {
      return { outcome: "request_changes", feedback: typeof answer.feedback === "string" ? answer.feedback : "" };
    }
    if (outcome === "approved") return { outcome: "approved" };
    return { outcome: "abandoned" };
  }
  const questions = Array.isArray(schema.questions) ? schema.questions : [];
  const answers = Array.isArray(answer.answers) ? answer.answers : [];
  if (method === "cursor/ask_question") {
    return {
      outcome: {
        outcome: "answered",
        answers: answers.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          return [{
            questionId: row.questionId,
            selectedOptionIds: Array.isArray(row.selectedOptionIds) ? row.selectedOptionIds : [],
            customText: row.customText ?? null,
          }];
        }),
      },
    };
  }
  const mapped: Record<string, string[]> = {};
  const annotations: Record<string, { notes: string }> = {};
  for (const question of questions) {
    if (!question || typeof question !== "object") continue;
    const row = question as BoundQuestion;
    const submitted = answers.find((item) => item && typeof item === "object" && (item as { questionId?: unknown }).questionId === row.id) as
      | { selectedOptionIds?: unknown; customText?: unknown }
      | undefined;
    const labels: string[] = [];
    for (const optionId of Array.isArray(submitted?.selectedOptionIds) ? submitted.selectedOptionIds : []) {
      const option = row.options.find((item) => item.id === optionId);
      labels.push(option?.label ?? String(optionId));
    }
    if (typeof submitted?.customText === "string" && submitted.customText !== "") {
      labels.push(submitted.customText);
      annotations[row.question] = { notes: submitted.customText };
    }
    mapped[row.question] = labels;
  }
  return Object.keys(annotations).length > 0
    ? { outcome: "accepted", answers: mapped, annotations }
    : { outcome: "accepted", answers: mapped };
}

export function isSensitivePermission(schema: InteractionSchema): boolean {
  const haystack = [
    schema.command,
    schema.path,
    schema.action,
    schema.tool,
    schema.reason,
  ].map((value) => (typeof value === "string" ? value : "")).join(" ").toLowerCase();
  return [
    "git push --force",
    "git push -f",
    "git push --force-with-lease",
    "push --force",
    "rm -rf",
    "chmod ",
    "chown ",
    "chgrp ",
    "setfacl",
    "sudo ",
    "mkfs",
    "dd if=",
  ].some((needle) => haystack.includes(needle));
}

export function validateWorkerAnswer(kind: string, schema: InteractionSchema, answer: Record<string, unknown>): void {
  if (kind === "permission") {
    const optionId = typeof answer.optionId === "string" ? answer.optionId : "";
    const options = Array.isArray(schema.options) ? schema.options : [];
    if (optionId === "") throw new Error("option_required");
    if (optionId.includes("always")) throw new Error("always_allow_forbidden");
    if (options.length > 0 && !options.some((option) => option && typeof option === "object" && (option as { optionId?: unknown }).optionId === optionId)) {
      if (!(answer.decision === "deny" && optionId === "reject-once")) {
        throw new Error("unknown_option_id");
      }
    }
    const selected = options.find((option) => option && typeof option === "object" && (option as { optionId?: unknown }).optionId === optionId) as
      | { kind?: unknown }
      | undefined;
    const kindName = typeof selected?.kind === "string" ? selected.kind : "";
    const deny = answer.decision === "deny" || kindName.includes("reject") || optionId.includes("reject");
    if (!deny && isSensitivePermission(schema) && answer.confirmSensitive !== true) {
      throw new Error("sensitive_command_denied");
    }
    return;
  }
  if (kind === "plan_review") {
    const outcome = typeof answer.outcome === "string" ? answer.outcome : "";
    if (!["approved", "request_changes", "abandoned", "cancelled"].includes(outcome)) {
      throw new Error("invalid_plan_outcome");
    }
    const feedback = typeof answer.feedback === "string" ? answer.feedback.trim() : "";
    if (outcome === "request_changes" && feedback === "") {
      throw new Error("feedback_required");
    }
    if (outcome !== "request_changes" && feedback !== "") {
      throw new Error("feedback_not_allowed");
    }
    return;
  }
  const questions = Array.isArray(schema.questions) ? schema.questions : [];
  const answers = Array.isArray(answer.answers) ? answer.answers : [];
  for (const question of questions) {
    if (!question || typeof question !== "object") continue;
    const row = question as BoundQuestion;
    const submitted = answers.find((item) => item && typeof item === "object" && (item as { questionId?: unknown }).questionId === row.id) as
      | { selectedOptionIds?: unknown; customText?: unknown }
      | undefined;
    if (!submitted) {
      if (row.required) throw new Error("missing_question_answer");
      continue;
    }
    const selected = Array.isArray(submitted.selectedOptionIds) ? submitted.selectedOptionIds.filter((item) => typeof item === "string") : [];
    for (const optionId of selected) {
      if (!row.options.some((option) => option.id === optionId)) throw new Error("unknown_option_id");
    }
    const custom = typeof submitted.customText === "string" ? submitted.customText.trim() : "";
    if (custom !== "" && !row.allowCustom) throw new Error("custom_text_not_allowed");
    if (row.multiSelect) {
      const count = selected.length + (custom !== "" ? 1 : 0);
      if (count < row.minSelect || count > row.maxSelect) throw new Error("invalid_cardinality");
    } else if ((selected.length === 1) === (custom !== "") || selected.length > 1) {
      throw new Error("invalid_cardinality");
    }
  }
}

export function interactionOutcome(result: unknown): "allowed" | "denied" | "cancelled" {
  const encoded = JSON.stringify(result ?? {});
  if (encoded.includes("allow") || encoded.includes("accepted") || encoded.includes("approved") || encoded.includes("answered")) {
    return "allowed";
  }
  if (encoded.includes("cancel") || encoded.includes("abandoned")) return "cancelled";
  return "denied";
}
