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

export function stripWorkflowJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function parseWorkflowEditorJson(
  text: string,
  fallbackName: string,
): { ok: true; program: WorkflowProgram } | { ok: false; error: string } {
  const source = stripWorkflowJsonFence(text);
  if (source === "") {
    return { ok: false, error: "JSON is empty." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : "invalid JSON";
    return { ok: false, error: `JSON could not be parsed: ${detail}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "JSON must be a workflow object with a blocks array." };
  }
  const record = parsed as Record<string, unknown>;
  const candidate =
    record.program && typeof record.program === "object" && !Array.isArray(record.program) && !Array.isArray(record.blocks)
      ? (record.program as Record<string, unknown>)
      : record;
  if (!Array.isArray(candidate.blocks)) {
    return { ok: false, error: "JSON must include a blocks array. Paste the workflow program, not a partial snippet." };
  }
  return { ok: true, program: asProgram(candidate, fallbackName) };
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
