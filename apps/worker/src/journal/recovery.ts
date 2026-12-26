export type DispatchClass = "never_started" | "known_complete" | "active" | "interrupted" | "uncertain";

export const CRASH_WINDOWS = ["before_dispatch", "after_dispatch", "after_commit", "before_ack"] as const;
export type CrashWindow = (typeof CRASH_WINDOWS)[number];

export class CrashWindowError extends Error {
  readonly window: CrashWindow;

  constructor(window: CrashWindow) {
    super(`crash_window:${window}`);
    this.name = "CrashWindowError";
    this.window = window;
  }
}

export function requestedCrashWindow(
  env: NodeJS.ProcessEnv = process.env,
  payload: Record<string, unknown> = {},
): CrashWindow | null {
  const raw = typeof payload.crashAt === "string" ? payload.crashAt : env.FIXTURE_CRASH_AT;
  return CRASH_WINDOWS.includes(raw as CrashWindow) ? (raw as CrashWindow) : null;
}

export function maybeCrash(window: CrashWindow, env: NodeJS.ProcessEnv = process.env, payload: Record<string, unknown> = {}): void {
  if (requestedCrashWindow(env, payload) === window) {
    throw new CrashWindowError(window);
  }
}

export function classifyDispatch(input: {
  journalState: string | null;
  hasNativeId: boolean;
  hasTerminalReceipt: boolean;
  inspect?: DispatchClass | null;
  live?: boolean;
  gitReceiptWithoutServerAck?: boolean;
  unmatchedRemoteRef?: boolean;
  localEditsWithoutReceipt?: boolean;
}): DispatchClass {
  if (input.hasTerminalReceipt) return "known_complete";
  if (input.unmatchedRemoteRef || input.gitReceiptWithoutServerAck || input.localEditsWithoutReceipt) return "uncertain";
  if (input.inspect === "known_complete" || input.inspect === "active" || input.inspect === "interrupted" || input.inspect === "uncertain") {
    return input.inspect;
  }
  if (input.live) return "active";
  if (!input.journalState || input.journalState === "intent") return "never_started";
  if (input.journalState === "started" && !input.hasNativeId) return "interrupted";
  if ((input.journalState === "started" || input.journalState === "dispatched") && input.hasNativeId) return "interrupted";
  if (input.journalState === "started" || input.journalState === "dispatched") return "uncertain";
  if (["succeeded", "failed", "cancelled", "rejected", "uncertain"].includes(input.journalState)) return "known_complete";
  return "uncertain";
}

export function shouldResend(classification: DispatchClass): boolean {
  return classification === "never_started";
}
