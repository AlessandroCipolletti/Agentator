import type { WorkflowInput } from "@agentator/contracts";

export type ParamIssue = {
  name: string;
  message: string;
};

export function defaultParamValues(inputs: WorkflowInput[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const input of inputs) {
    if (input.default === undefined) {
      values[input.name] = input.type === "bool" ? "false" : "";
      continue;
    }
    if (input.type === "string") values[input.name] = String(input.default);
    else if (input.type === "bool") values[input.name] = input.default === true ? "true" : "false";
    else if (input.type === "number") values[input.name] = String(input.default);
    else values[input.name] = JSON.stringify(input.default);
  }
  return values;
}

export function validateWorkflowParams(inputs: WorkflowInput[], values: Record<string, string>): ParamIssue[] {
  const issues: ParamIssue[] = [];
  for (const input of inputs) {
    const raw = values[input.name] ?? "";
    const empty = raw.trim() === "";
    if (empty) {
      if (input.required) {
        issues.push({ name: input.name, message: `${input.name} is required` });
      }
      continue;
    }
    if (input.type === "bool" && raw !== "true" && raw !== "false") {
      issues.push({ name: input.name, message: `${input.name} must be true or false` });
    }
    if (input.type === "number" && !Number.isFinite(Number(raw))) {
      issues.push({ name: input.name, message: `${input.name} must be a number` });
    }
    if (input.type === "array" || input.type === "object") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (input.type === "array" && !Array.isArray(parsed)) {
          issues.push({ name: input.name, message: `${input.name} must be a JSON array` });
        }
        if (input.type === "object" && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
          issues.push({ name: input.name, message: `${input.name} must be a JSON object` });
        }
      } catch {
        issues.push({ name: input.name, message: `${input.name} must be valid JSON` });
      }
    }
  }
  return issues;
}

export function encodeWorkflowInputs(inputs: WorkflowInput[], values: Record<string, string>): Record<string, unknown> {
  const encoded: Record<string, unknown> = {};
  for (const input of inputs) {
    const raw = values[input.name] ?? "";
    if (raw.trim() === "" && !input.required) continue;
    if (input.type === "string") encoded[input.name] = raw;
    else if (input.type === "bool") encoded[input.name] = raw === "true";
    else if (input.type === "number") encoded[input.name] = Number(raw);
    else encoded[input.name] = JSON.parse(raw) as unknown;
  }
  return encoded;
}

const EXECUTABLE_BLOCKS = new Set(["prompt", "set_variable", "approval", "discover_files", "for_each", "if"]);
const DEFERRED_BLOCKS = new Set<string>();

export function programHasDeferredBlocks(program: unknown): boolean {
  if (!program || typeof program !== "object") return true;
  const blocks = (program as { blocks?: unknown }).blocks;
  return walkDeferred(blocks);
}

function walkDeferred(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return true;
  for (const block of blocks) {
    if (!block || typeof block !== "object") return true;
    const record = block as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (DEFERRED_BLOCKS.has(type) || !EXECUTABLE_BLOCKS.has(type)) return true;
    for (const child of ["blocks", "then", "else"]) {
      if (child in record && walkDeferred(record[child])) return true;
    }
  }
  return false;
}

export function publishedInputs(program: unknown): WorkflowInput[] {
  if (!program || typeof program !== "object") return [];
  const inputs = (program as { inputs?: unknown }).inputs;
  if (!Array.isArray(inputs)) return [];
  return inputs.filter((item): item is WorkflowInput => {
    if (!item || typeof item !== "object") return false;
    const input = item as Record<string, unknown>;
    return typeof input.name === "string" && typeof input.type === "string" && typeof input.required === "boolean";
  });
}
