import type { WorkflowPreview, WorkflowPreviewStep, WorkflowProgram } from "@agentator/contracts";
import { asBlocks, type WorkflowBlock } from "./tree.ts";

export type PreviewTableRow = {
  key: string;
  order: string;
  prompt: string;
  mode: string;
  status: string;
  depth: number;
};

function findBlock(blocks: unknown, id: string): WorkflowBlock | null {
  for (const block of asBlocks(blocks)) {
    if (block.id === id) return block;
    if (block.type === "for_each") {
      const found = findBlock(block.blocks, id);
      if (found) return found;
    }
    if (block.type === "if") {
      const thenFound = findBlock(block.then, id);
      if (thenFound) return thenFound;
      const elseFound = findBlock(block.else, id);
      if (elseFound) return elseFound;
    }
  }
  return null;
}

function promptMode(program: WorkflowProgram, id: string): string {
  const block = findBlock(program.blocks, id);
  if (!block || block.type !== "prompt") return "—";
  const mode = typeof block.nativeMode === "string" ? block.nativeMode : "inherit";
  if (mode === "plan") return "Plan";
  if (mode === "agent") return "Agent";
  if (mode === "inherit") return "Inherit";
  return mode;
}

function countPreviewPrompts(steps: WorkflowPreviewStep[]): number {
  let count = 0;
  for (const step of steps) {
    if (step.type === "prompt") count += 1;
    if (step.children) count += countPreviewPrompts(step.children);
  }
  return count;
}

function rowStatus(step: WorkflowPreviewStep, valid: boolean, conditional: boolean): string {
  if (!valid) return "Blocked";
  if (step.estimate || (step.type === "for_each" && step.iterations == null)) return "Dynamic";
  if (conditional || step.note === "then" || step.note === "else") return "Conditional";
  return "Ready";
}

function walkSteps(
  steps: WorkflowPreviewStep[],
  program: WorkflowProgram,
  valid: boolean,
  conditional: boolean,
  depth: number,
  order: { next: number },
  rows: PreviewTableRow[],
) {
  for (const step of steps) {
    if (step.type === "for_each") {
      const childPrompts = countPreviewPrompts(step.children ?? []);
      const known = step.iterations != null && step.estimate !== true;
      const span = known ? Math.max(0, (step.iterations ?? 0) * childPrompts) : 0;
      const start = order.next;
      const end = span > 0 ? start + span - 1 : start;
      rows.push({
        key: step.path,
        order: span > 1 ? `${start}–${end}` : span === 1 ? String(start) : "—",
        prompt: `${step.label} × ${known ? String(step.iterations) : "unknown"}`,
        mode: "—",
        status: !valid ? "Blocked" : "Dynamic",
        depth,
      });
      if (span > 0) order.next += span;
      continue;
    }
    if (step.type === "if") {
      rows.push({
        key: step.path,
        order: "—",
        prompt: step.label,
        mode: "—",
        status: rowStatus(step, valid, true),
        depth,
      });
      if (step.children && step.children.length > 0) {
        walkSteps(step.children, program, valid, true, depth + 1, order, rows);
      }
      continue;
    }
    const current = order.next;
    if (step.type === "prompt") order.next += 1;
    rows.push({
      key: step.path,
      order: step.type === "prompt" ? String(current) : "—",
      prompt: step.label,
      mode: promptMode(program, step.id),
      status: rowStatus(step, valid, conditional),
      depth,
    });
  }
}

export function previewTableRows(preview: WorkflowPreview, program: WorkflowProgram, valid: boolean): PreviewTableRow[] {
  const rows: PreviewTableRow[] = [];
  walkSteps(preview.steps, program, valid, false, 0, { next: 1 }, rows);
  return rows;
}

export function previewTotalLabel(preview: WorkflowPreview | null): string {
  if (!preview) return "Validate to inspect the prompt total.";
  if (preview.estimate || preview.promptCount == null) return "Estimated prompts: unknown";
  return `Prompt total: ${preview.promptCount}`;
}

export function promptOrderLabel(index: number): string {
  return String(index + 1).padStart(2, "0");
}

export function sequenceStatusLabel(status: unknown): string {
  const value = typeof status === "string" ? status : "unknown";
  if (value === "succeeded" || value === "completed") return "Complete";
  if (value === "current" || value === "running") return "Running";
  if (value === "pending" || value === "queued") return "Queued";
  if (value === "waiting_dynamic") return "Unknown";
  if (value === "skipped") return "Skipped";
  if (value === "failed") return "Failed";
  if (value === "cancelled") return "Cancelled";
  return value;
}

export function runProgressLabel(progress: { completedPromptCount?: number; knownPromptCount?: number | null; promptCountKnown?: boolean } | undefined): string {
  if (!progress) return "unknown";
  const completed = typeof progress.completedPromptCount === "number" ? progress.completedPromptCount : 0;
  if (progress.promptCountKnown !== true || progress.knownPromptCount == null) return `${completed} / unknown`;
  return `${completed} / ${progress.knownPromptCount}`;
}

export function runStatusLabel(status: string): string {
  if (status === "running") return "Running";
  if (status === "completed") return "Complete";
  if (status === "queued") return "Queued";
  if (status === "failed") return "Failed";
  if (status === "cancelled") return "Cancelled";
  if (status.startsWith("paused") || status === "waiting_interaction" || status === "waiting_dynamic" || status === "recovering") return "Paused";
  return status;
}
