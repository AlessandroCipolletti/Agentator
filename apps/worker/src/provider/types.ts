export const PINNED_GROK_VERSION = "2.0.21";
export const SIGNED_OFF_ADAPTER = "acp-stdio";
export const AUTH_IDENTITY_REF = "cached-grok-login";
export const DEFAULT_MODEL = "grok-4.7";
export const DIAGNOSTIC_BOUND = 1500;

export type NativeMode = "agent" | "plan";

export type ScopeAccess = "read_write" | "read_only";

export type ScopeRoot = {
  folderId: string;
  relativePath: string;
  access: ScopeAccess;
};

export type ScopeSnapshot = {
  kind: "project" | "global";
  workspaceId: string;
  primaryRootId: string;
  roots: ScopeRoot[];
};

export type ResolvedScope = {
  snapshot: ScopeSnapshot;
  cwd: string;
  readWrite: string[];
  readOnly: string[];
  deny: string[];
  profileName: string;
};

export type CapabilityReport = {
  adapter: typeof SIGNED_OFF_ADAPTER;
  version: string;
  available: boolean;
  authenticated: boolean;
  blockedReason: string | null;
  models: string[];
  modes: NativeMode[];
};

export type NativeSessionRef = {
  appSessionId: string;
  nativeSessionId: string;
  adapterVersion: string;
  authIdentityRef: string;
};

export type CreateNativeSession = {
  appSessionId: string;
  scope: ResolvedScope;
  model: string;
  mode: NativeMode;
  speed?: string;
  effort?: string | null;
  credentialRef: string;
};

export type TurnInput = {
  appSessionId: string;
  dispatchId: string;
  prompt: string;
  model: string;
  mode: NativeMode;
  scope: ResolvedScope;
  credentialRef: string;
  permissionPolicy: "deny-by-default";
  nativeFileRef?: string | null;
  commandId?: string;
  epoch?: number;
  attempt?: number;
  fencingGeneration?: number;
};

export type UsageReport = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  billedAmount: number | null;
  source: string;
  recordedAt: string;
};

export type NormalizedAgentEvent =
  | { type: "turn_started"; dispatchId: string; nativeSessionId: string }
  | {
      type: "interaction_requested";
      kind: string;
      nativeRequestId: string | null;
      nativeSessionId?: string;
      method?: string;
      schema?: Record<string, unknown>;
    }
  | { type: "interaction_acknowledged"; kind: string; outcome: "allowed" | "denied" | "cancelled"; nativeRequestId?: string | null; nativeSessionId?: string }
  | { type: "interaction_stale"; kind: string; nativeRequestId?: string | null; nativeSessionId?: string }
  | { type: "final_response"; text: string | null; stopReason: string | null }
  | { type: "usage_reported"; usage: UsageReport | null }
  | { type: "turn_succeeded"; stopReason: string | null }
  | { type: "turn_failed"; error: string; retryable: boolean }
  | { type: "turn_uncertain"; error: string }
  | { type: "turn_cancelled"; stopReason: string | null };

export type ReconcileResult = {
  classification: "never_started" | "active" | "known_complete" | "interrupted" | "uncertain";
  nativeSessionId: string | null;
  receipt: Record<string, unknown> | null;
};

export type NativeInteractionResponse = {
  nativeRequestId: string;
  outcome?: "deny" | "cancel" | "allow_once";
  result?: unknown;
};

export type InteractionReceipt = {
  accepted: boolean;
  reason: string;
};

export type CancelResult = {
  status: "cancelled" | "uncertain";
  evidence: string;
};

export type TurnOutcome = {
  status: "succeeded" | "failed" | "cancelled" | "uncertain";
  events: NormalizedAgentEvent[];
  text: string | null;
  error: string | null;
  stopReason: string | null;
  usage: UsageReport | null;
  nativeSessionId: string | null;
  diagnostic: string | null;
  retryable: boolean;
};

export interface CodingAgentAdapter {
  probe(profileId: string): Promise<CapabilityReport>;
  createSession(input: CreateNativeSession): Promise<NativeSessionRef>;
  resumeSession(ref: NativeSessionRef, scope: ResolvedScope, mode?: NativeMode, model?: string, speed?: string, effort?: string | null): Promise<NativeSessionRef>;
  sendTurn(ref: NativeSessionRef, input: TurnInput): AsyncIterable<NormalizedAgentEvent>;
  inspectTurn(ref: NativeSessionRef, dispatchId: string): Promise<ReconcileResult>;
  respondToInteraction(ref: NativeSessionRef, input: NativeInteractionResponse): Promise<InteractionReceipt>;
  cancelTurn(ref: NativeSessionRef): Promise<CancelResult>;
  closeSession(ref: NativeSessionRef): Promise<void>;
}
