import type { InteractionQuestion, InteractionRecord, PermissionOption } from "@agentator/contracts";

export type QuestionDraft = {
  selectedOptionIds: string[];
  customText: string;
};

const SENSITIVE = [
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
];

export function isSensitivePermission(schema: InteractionRecord["schema"]): boolean {
  const haystack = `${schema.command ?? ""} ${schema.path ?? ""} ${schema.action ?? ""} ${schema.tool ?? ""} ${schema.reason ?? ""}`.toLowerCase();
  return SENSITIVE.some((needle) => haystack.includes(needle));
}

export function visiblePermissionOptions(options: PermissionOption[] | undefined): PermissionOption[] {
  return (options ?? []).filter((option) => !`${option.kind} ${option.optionId}`.toLowerCase().includes("always"));
}

export function isAllowOption(option: PermissionOption): boolean {
  return option.kind === "allow_once" || option.kind === "allow" || option.optionId.includes("allow");
}

export function isDenyOption(option: PermissionOption): boolean {
  return ["reject_once", "reject", "deny"].includes(option.kind) || option.optionId.includes("reject") || option.optionId.includes("deny");
}

export function validateQuestionDrafts(questions: InteractionQuestion[], drafts: Record<string, QuestionDraft>): string | null {
  for (const question of questions) {
    const draft = drafts[question.id] ?? { selectedOptionIds: [], customText: "" };
    const selected = [...new Set(draft.selectedOptionIds.filter(Boolean))];
    const custom = draft.customText.trim();
    const advertised = new Set(question.options.map((option) => option.id));
    if (selected.some((id) => !advertised.has(id))) {
      return "unknown_option_id";
    }
    if (custom !== "" && !question.allowCustom) {
      return "custom_text_not_allowed";
    }
    if (question.multiSelect) {
      const count = selected.length + (custom !== "" ? 1 : 0);
      if (count < question.minSelect || count > question.maxSelect) {
        return "invalid_cardinality";
      }
    } else {
      const hasOption = selected.length === 1;
      const hasCustom = custom !== "";
      if ((hasOption && hasCustom) || (!hasOption && !hasCustom) || selected.length > 1) {
        if (!question.required && !hasOption && !hasCustom) {
          continue;
        }
        return "invalid_cardinality";
      }
    }
  }
  return null;
}

export function questionAnswerBody(
  interaction: InteractionRecord,
  drafts: Record<string, QuestionDraft>,
): Record<string, unknown> {
  const questions = interaction.schema.questions ?? [];
  return {
    expectedRevision: interaction.revision,
    nativeRequestId: interaction.nativeRequestId,
    answers: questions.map((question) => {
      const draft = drafts[question.id] ?? { selectedOptionIds: [], customText: "" };
      const custom = draft.customText.trim();
      return {
        questionId: question.id,
        selectedOptionIds: draft.selectedOptionIds,
        customText: custom !== "" ? custom : undefined,
      };
    }),
  };
}

export function defaultDrafts(interaction: InteractionRecord): Record<string, QuestionDraft> {
  const drafts: Record<string, QuestionDraft> = {};
  for (const question of interaction.schema.questions ?? []) {
    drafts[question.id] = {
      selectedOptionIds: question.defaultOptionId ? [question.defaultOptionId] : [],
      customText: "",
    };
  }
  return drafts;
}

export function displayText(value: string | null | undefined): string {
  const raw = (value ?? "").replace(/<[^>]*>/g, "");
  let output = "";
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === "[") {
      const close = raw.indexOf("]", index + 1);
      if (close !== -1 && raw[close + 1] === "(") {
        let depth = 1;
        let cursor = close + 2;
        while (cursor < raw.length && depth > 0) {
          if (raw[cursor] === "(") depth += 1;
          if (raw[cursor] === ")") depth -= 1;
          cursor += 1;
        }
        if (depth === 0) {
          output += raw.slice(index + 1, close);
          index = cursor - 1;
          continue;
        }
      }
    }
    output += raw[index];
  }
  return output;
}

export function defaultOptionLabel(question: InteractionQuestion): string | null {
  if (!question.defaultOptionId) return null;
  const match = question.options.find((option) => option.id === question.defaultOptionId);
  return match?.label ?? question.defaultOptionId;
}

export function planPreviewText(schema: InteractionRecord["schema"]): string {
  const content = schema.planContent || schema.preview || "";
  return displayText(content);
}

export function validatePlanDraft(outcome: string, feedback: string): string | null {
  if (!["approved", "request_changes", "abandoned", "cancelled"].includes(outcome)) {
    return "invalid_plan_outcome";
  }
  const notes = feedback.trim();
  if (notes.length > 2000) return "feedback_too_large";
  if (outcome === "request_changes" && notes === "") return "feedback_required";
  if (outcome !== "request_changes" && notes !== "") return "feedback_not_allowed";
  return null;
}

export function planAnswerBody(
  interaction: InteractionRecord,
  outcome: "approved" | "request_changes" | "abandoned",
  feedback = "",
): Record<string, unknown> {
  return {
    expectedRevision: interaction.revision,
    nativeRequestId: interaction.nativeRequestId,
    outcome,
    feedback: outcome === "request_changes" ? feedback.trim() : undefined,
  };
}
