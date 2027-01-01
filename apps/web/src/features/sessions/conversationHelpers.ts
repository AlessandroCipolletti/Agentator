import type { CapabilityCatalogue, SessionRecord, WorkflowDefinition } from "@agentator/contracts";
import { decodeComposerSelection } from "@agentator/contracts";
import { formatClock as formatDisplayClock } from "../../formatDate";

export const DRAFT_PREFIX = "agentator.draft.";
export const PINNED_MODELS = ["grok-4.7", "grok-4.6", "composer-2.5"] as const;
export const PINNED_MODES = ["agent", "plan"] as const;

export function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

export function newDraftKey(projectId: string | null): string {
  return `${DRAFT_PREFIX}new.${projectId ?? "global"}`;
}

export function readStoredDraft(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function folderName(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
}

export function formatClock(value: string | null | undefined): string {
  return formatDisplayClock(value);
}

export function sessionStatusLabel(session: SessionRecord | null, reachability: string, creating: boolean): string {
  if (creating || !session) return "New session";
  if (session.archivedAt) return "Archived";
  if (reachability !== "online" && (session.state === "queued" || session.state === "running" || session.blockedReason === "worker_offline" || session.state === "offline")) {
    return "Waiting for worker";
  }
  if (session.state === "paused") return "Paused";
  if (session.state === "running") return "Running";
  if (session.state === "queued") return "Queued";
  if (session.state === "quota_blocked") return "Quota blocked";
  if (session.state === "recovering" || session.blockedReason === "needs_recovery") return "Needs recovery";
  if (session.state === "awaiting_answer") return "Needs answer";
  if (session.state === "awaiting_permission" || session.state === "awaiting_plan_review") return "Waiting";
  if ((session.state === "idle" || session.state === "ready") && ((session.completedCount ?? 0) > 0 || session.workflowCompleted)) {
    return "Completed";
  }
  if (session.state === "idle" || session.state === "ready") return "Ready";
  return session.state;
}

export function statusClass(label: string): string {
  if (label === "Running" || label === "Completed" || label === "Ready" || label === "Idle") return "ok";
  if (
    label === "Paused" ||
    label === "Waiting" ||
    label === "Needs answer" ||
    label === "Queued" ||
    label === "Quota blocked" ||
    label === "Waiting for worker" ||
    label === "New session" ||
    label === "Needs recovery"
  ) {
    return "warn";
  }
  if (label === "Archived") return "";
  return "err";
}

export function catalogueModels(catalogue: CapabilityCatalogue | null): Array<{ id: string }> {
  const fromCatalogue = (catalogue?.models ?? [])
    .filter((item) => item.included !== false && item.id !== "fixture")
    .map((item) => ({ id: item.id }));
  if (fromCatalogue.length > 0) return fromCatalogue;
  return PINNED_MODELS.map((id) => ({ id }));
}

export function modelSupportsFast(catalogue: CapabilityCatalogue | null, modelId: string): boolean {
  const model = catalogue?.models.find((item) => item.id === modelId);
  if (!model) return true;
  return (model.speeds ?? []).includes("fast");
}

export function composerSpeed(fast: boolean): "standard" | "fast" {
  return fast ? "fast" : "standard";
}

export function catalogueModes(catalogue: CapabilityCatalogue | null): Array<{ id: string }> {
  const fromCatalogue = (catalogue?.modes ?? []).map((item) => ({ id: item.id }));
  if (fromCatalogue.length > 0) return fromCatalogue;
  return PINNED_MODES.map((id) => ({ id }));
}

export function nativeModeLabel(modeId: string): string {
  if (modeId === "plan") return "Plan";
  if (modeId === "agent") return "Agent";
  return modeId;
}

export function composerModeLabel(modeChoice: string, workflows: WorkflowDefinition[]): string {
  const selected = decodeComposerSelection(modeChoice);
  if (!selected || selected.kind === "native") return nativeModeLabel(selected?.mode ?? "agent");
  return workflows.find((item) => item.id === selected.definitionId)?.name ?? "Workflow";
}

export function isWorkspaceScope(kind: string | undefined, projectId: string | null | undefined): boolean {
  return kind === "global" || (!projectId && kind !== "project");
}

export function titleFromPrompt(prompt: string): string {
  return prompt
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join(" ");
}

export function isDefaultSessionTitle(title: string): boolean {
  return title === "Global session" || title === "New session";
}
