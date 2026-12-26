import { emptyWorkflowDraft, type WorkflowProgram } from "@agentator/contracts";

export function asProgram(value: unknown, fallbackName: string): WorkflowProgram {
  const empty = emptyWorkflowDraft(fallbackName) as WorkflowProgram;
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const draft = value as Record<string, unknown>;
  return {
    schemaVersion: typeof draft.schemaVersion === "number" ? draft.schemaVersion : 1,
    name: typeof draft.name === "string" ? draft.name : fallbackName,
    description: typeof draft.description === "string" ? draft.description : undefined,
    inputs: Array.isArray(draft.inputs) ? (draft.inputs as WorkflowProgram["inputs"]) : [],
    blocks: Array.isArray(draft.blocks) ? (draft.blocks as Array<Record<string, unknown>>) : [],
  };
}

export function programWithMeta(program: WorkflowProgram, name: string, description: string): WorkflowProgram {
  const next: WorkflowProgram = {
    ...program,
    schemaVersion: 1,
    name,
    inputs: program.inputs ?? [],
    blocks: program.blocks ?? [],
  };
  if (description.trim() === "") {
    delete next.description;
  } else {
    next.description = description;
  }
  return next;
}
