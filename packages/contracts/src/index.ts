export {
  WORKFLOW_SCHEMA_VERSION,
  WORKFLOW_MAX_JSON_BYTES,
  WORKFLOW_MAX_BLOCKS,
  WORKFLOW_MAX_NESTING,
  WORKFLOW_MAX_EXPR_DEPTH,
  WORKFLOW_MAX_TEMPLATE,
  WORKFLOW_MAX_INPUTS,
  WORKFLOW_MAX_NAME,
  WORKFLOW_MAX_DESCRIPTION,
  WORKFLOW_MAX_LABEL,
  WORKFLOW_MAX_ATTACHMENTS,
  WORKFLOW_BUILTINS,
  WORKFLOW_BLOCK_TYPES,
  WORKFLOW_LOOP_FIELDS,
  WORKFLOW_REF_FIELDS,
  emptyWorkflowDraft,
  validateWorkflowProgram,
  validateSampleInputs,
  previewWorkflowProgram,
  countWorkflowBlocks,
} from "./workflow.js";
export type {
  WorkflowIssue,
  WorkflowValidation,
  WorkflowValidateOptions,
  WorkflowPreview,
  WorkflowPreviewStep,
} from "./workflow.js";
import type { WorkflowIssue, WorkflowPreview } from "./workflow.js";

export const API_PREFIX = "/api/v1";
export const SCHEMA_VERSION = 1;
export const JSON_BODY_MAX_BYTES = 2097152;
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const REQUEST_ID_HEADER = "X-Request-Id";
export const CSRF_HEADER = "X-CSRF-Token";
export const AUTH_COOKIE = "agentator_session";
export const AUTH_TTL_DAYS = 14;
export const WORKER_ID_HEADER = "X-Worker-Id";
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export const ERROR_CODES = [
  "invalid",
  "auth",
  "forbidden",
  "missing",
  "conflict",
  "invalid_workflow",
  "throttle",
  "temporary",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ApiError = {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  requestId: string;
  details?: Record<string, unknown>;
};

export type ApiSuccess<T> = {
  ok: true;
  data: T;
  error: null;
  requestId: string;
  schemaVersion: number;
};

export type ApiFailure = {
  ok: false;
  data: null;
  error: ApiError;
  requestId: string;
  schemaVersion: number;
};

export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure;

export type HealthData = {
  status: "ok" | "degraded";
  schemaVersion: number;
  database: "reachable" | "unreachable";
  config: "ok" | "invalid";
};

export type DiagnosticsData = {
  status: "ok" | "degraded";
  checks: Record<string, string>;
  failed: string[];
  https: boolean;
  migration: string | null;
  worker: Record<string, unknown> | null;
  inventory: Record<string, unknown> | null;
  models: string[];
  billing: Array<Record<string, unknown>>;
  push: { vapidConfigured: boolean; phoneDeliveryClaimed: boolean };
  providerVersion: string | null;
  schemaVersion: number;
};

export type AuthSession = {
  id: string;
  deviceAlias: string;
  issuedAt: string;
  expiresAt: string;
  lastUsedAt: string;
  current?: boolean;
};

export type AuthSessionData = {
  authenticated: boolean;
  csrfToken?: string;
  session?: AuthSession;
  expiresAt?: string;
};

export type AuthDevicesData = {
  devices: AuthSession[];
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
  schemaVersion: number;
};

export type WorkerReachability = "online" | "stale" | "offline";

export type WorkerStatus = {
  id: string;
  installationId: string;
  approvedName: string;
  epoch: number;
  capabilities: string[];
  status: string;
  reachability: WorkerReachability;
  lastHeartbeatAt: string | null;
  version: string | null;
};

export type WorkspaceSummary = {
  id: string;
  displayLabel: string;
  rootRef: string;
  inventoryRevision: number;
  lastInventoryAt: string | null;
};

export type FolderInventoryItem = {
  id: string;
  stableRootId: string;
  relativePath: string;
  gitBranch: string | null;
  gitRemoteAlias: string | null;
  status: "available" | "unavailable";
  inventoryRevision: number;
};

export type QueueCommand = {
  id: string;
  type: string;
  status: string;
  payload: Record<string, unknown>;
  sequence: number;
  revision: number;
  fencingGeneration: number;
  attempt: number;
  leaseExpiresAt: string | null;
  result: Record<string, unknown> | null;
};

export type WorkspaceData = {
  worker: WorkerStatus | null;
  workspace: WorkspaceSummary | null;
  commands: QueueCommand[];
};

export type ChangeItem = {
  cursor: number;
  entityType: string;
  entityId: string;
  revision: number;
  eventKind: string;
  createdAt: string;
};

export type ChangesData = {
  items: ChangeItem[];
  nextCursor: number;
  resyncRequired: boolean;
};

export type MutationGuard = {
  expectedRevision: number;
};

export type ChangeCursor = {
  after: string | null;
  schemaVersion: number;
};

export const HTTP_ERROR_STATUS = {
  invalid: 400,
  auth: 401,
  forbidden: 403,
  missing: 404,
  conflict: 409,
  invalid_workflow: 422,
  throttle: 429,
  temporary: 503,
} as const;

export const MUTATION_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

export function httpStatusFor(code: string): number {
  return HTTP_ERROR_STATUS[code as ErrorCode] ?? 400;
}

export function isMutationMethod(method: string): boolean {
  return (MUTATION_METHODS as readonly string[]).includes(method.toUpperCase());
}

export function isApiEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  if (!value || typeof value !== "object") return false;
  const envelope = value as Record<string, unknown>;
  if (typeof envelope.ok !== "boolean") return false;
  if (typeof envelope.requestId !== "string" || envelope.requestId.length === 0) return false;
  if (envelope.schemaVersion !== SCHEMA_VERSION) return false;
  if (envelope.ok) return envelope.error === null && "data" in envelope;
  const error = envelope.error as Record<string, unknown> | null;
  return (
    envelope.data === null &&
    !!error &&
    typeof error.code === "string" &&
    (ERROR_CODES as readonly string[]).includes(error.code) &&
    typeof error.message === "string" &&
    typeof error.retryable === "boolean" &&
    typeof error.requestId === "string"
  );
}

export function isCursorPage(value: unknown): value is CursorPage<unknown> {
  if (!value || typeof value !== "object") return false;
  const page = value as Record<string, unknown>;
  return (
    Array.isArray(page.items) &&
    (page.nextCursor === null || typeof page.nextCursor === "string") &&
    page.schemaVersion === SCHEMA_VERSION
  );
}

export function isHealthData(value: unknown): value is HealthData {
  if (!value || typeof value !== "object") return false;
  const health = value as Record<string, unknown>;
  return (
    (health.status === "ok" || health.status === "degraded") &&
    health.schemaVersion === SCHEMA_VERSION &&
    (health.database === "reachable" || health.database === "unreachable") &&
    (health.config === "ok" || health.config === "invalid")
  );
}

export function isDiagnosticsData(value: unknown): value is DiagnosticsData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  const checks = data.checks;
  return (
    (data.status === "ok" || data.status === "degraded") &&
    !!checks &&
    typeof checks === "object" &&
    Array.isArray(data.failed) &&
    typeof data.https === "boolean" &&
    Array.isArray(data.models) &&
    Array.isArray(data.billing) &&
    !!data.push &&
    typeof data.push === "object" &&
    (data.providerVersion === null || typeof data.providerVersion === "string") &&
    data.schemaVersion === SCHEMA_VERSION
  );
}

export function isAuthSessionData(value: unknown): value is AuthSessionData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.authenticated === "boolean";
}

export function isAuthDevicesData(value: unknown): value is AuthDevicesData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return Array.isArray(data.devices);
}

export function isCapabilityCatalogue(value: unknown): value is CapabilityCatalogue {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.revision === "number" && Array.isArray(data.models) && Array.isArray(data.modes);
}

export function isWorkspaceData(value: unknown): value is WorkspaceData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return Array.isArray(data.commands);
}

export function isFolderPage(value: unknown): value is CursorPage<FolderInventoryItem> {
  return isCursorPage(value);
}

export function isChangesData(value: unknown): value is ChangesData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return Array.isArray(data.items) && typeof data.nextCursor === "number" && typeof data.resyncRequired === "boolean";
}

export type RootAccess = "read_write" | "read_only";

export type ProjectDefaults = {
  instruction: string | null;
  model: string | null;
  mode: string | null;
  concurrency: number | null;
};

export type ProjectRoot = {
  folderId: string;
  stableRootId?: string;
  relativePath: string;
  access: RootAccess;
  primary: boolean;
  status?: string;
  broken?: boolean;
};

export type ProjectRecord = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  defaults: ProjectDefaults;
  sortOrder: number;
  scopeRevision: number;
  revision: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  brokenRoots: boolean;
  roots?: ProjectRoot[];
};

export type ScopeSnapshot = {
  schemaVersion: number;
  kind: "project" | "global";
  workspaceId: string;
  projectId: string | null;
  scopeRevision: number;
  primaryRootId: string;
  roots: Array<{ folderId: string; relativePath: string; access: RootAccess }>;
  projectName?: string | null;
  instruction: string | null;
  capturedAt: string;
};

export type SessionRecord = {
  id: string;
  projectId: string | null;
  workspaceId: string;
  title: string;
  mode: string | null;
  model: string | null;
  profileAlias?: string | null;
  rehydrationRequired?: boolean;
  rehydrationReason?: string | null;
  contextLoss?: boolean;
  failoverAlias?: string | null;
  state: string;
  revision: number;
  scopeRevision: number;
  scopeSnapshot: ScopeSnapshot;
  nativeSessionRef: string | null;
  archivedAt: string | null;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
  completedCount?: number;
  queuedCount?: number;
  promptCount?: number;
  promptCountKnown?: boolean;
  currentPromptTitle?: string | null;
  currentPhase?: string | null;
  elapsedMs?: number | null;
  blockedReason?: string | null;
  currentModel?: string | null;
  gitSummary?: GitTurnSummary | null;
  workflowRun?: WorkflowRunSummary | null;
  workflowCompleted?: boolean;
  recovery?: SessionRecovery | null;
  quotaResetAt?: string | null;
};

export type SessionRecovery = {
  commandId: string;
  turnId: string | null;
  classification: string;
  dispatchId: string | null;
  reason: string;
  actions: string[];
  contextLoss: boolean;
  exactlyOnce: boolean;
  handoff?: boolean;
};

export type WorkflowRunProgress = {
  currentBlockId: string | null;
  currentBlockLabel: string | null;
  currentBlockType: string | null;
  completedPromptCount: number;
  waitingPromptCount: number;
  knownPromptCount: number | null;
  promptCountKnown: boolean;
  futureKnownPrompts: Array<Record<string, unknown>>;
  dynamicPlaceholders: Array<Record<string, unknown>>;
  iteration: number | string | null;
  iterationKnown: boolean;
  progressPercent: number | null;
  currentMode: string;
  currentModel: string;
  error: string | null;
  blockedReason: string | null;
  queuedManualFollowUp: Array<Record<string, unknown>>;
  lastActivityAt: string;
  elapsedMs: number | null;
  sequence: Array<Record<string, unknown>>;
  succeededTurns: number;
};

export type WorkflowRunSummary = {
  id: string;
  definitionId: string;
  version: number;
  status: string;
  cursor: Record<string, unknown>;
  revision: number;
  activeTurnId: string | null;
  pendingApproval: {
    kind: string;
    blockId: string | null;
    decisions: string[];
    template: string | null;
  } | null;
  pendingAttachmentAsk?: {
    kind: string;
    blockId: string | null;
    reason: string;
    path: string | null;
  } | null;
  progress?: WorkflowRunProgress;
  completedBadge?: boolean;
  lastPreview?: {
    relativePath: string;
    contentHash: string;
    size: number;
    preview: string;
    previewTruncated: boolean;
    rootId?: string | null;
  } | null;
  previewPending?: {
    commandId: string;
    relativePath: string;
    contentHash: string;
  } | null;
  previewError?: string | null;
  pauseAndInsert?: {
    turnId: string;
    messageId: string;
    sequence: number;
  } | null;
  createdAt?: string;
  finishedAt?: string | null;
};

export type WorkflowRunRecord = WorkflowRunSummary & {
  sessionId: string;
  createdAt: string;
  finishedAt: string | null;
  program?: Record<string, unknown>;
  originalText?: string;
  modelDefaults?: Record<string, unknown>;
  scopeSnapshot?: Record<string, unknown>;
  counts?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  variables?: Array<{ frame: string; name: string; value: unknown; revision: number }>;
  blockRuns?: Array<Record<string, unknown>>;
  remainingModifications?: Array<Record<string, unknown>>;
  schemaVersion: number;
};

export type GitRepoReceipt = {
  identity: string;
  baselineHead: string;
  resultingHead: string;
  branch: string;
  remote: string | null;
  outcome: "changed" | "no-op";
  success: boolean;
  pushed: boolean;
  pushSha: string | null;
  error: string | null;
  sessionId?: string;
  turnId?: string;
  commandId?: string;
};

export type GitTurnSummary = {
  pause: boolean;
  error: string | null;
  repos: GitRepoReceipt[];
};

export type TranscriptMessage = {
  id: string;
  sessionId: string;
  sequence: number;
  role: string;
  origin: string;
  content: string;
  turnId: string | null;
  finalStatus: string | null;
  createdAt: string;
  durationMs?: number | null;
  errorSummary?: string | null;
  usage?: Record<string, unknown> | null;
  turnStatus?: string | null;
  mode?: string | null;
  modelId?: string | null;
  modelSpeed?: string | null;
  modelEffort?: string | null;
  artifact?: PlanArtifactRef | null;
  attachmentRefs?: Array<{
    rootId?: string;
    relativePath: string;
    basename?: string;
    contentHash?: string;
    size?: number;
  }>;
  blockId?: string | null;
};

export type PlanArtifactRef = {
  rootId: string;
  relativePath: string;
  contentHash: string;
  size: number;
};

export type CapabilityCatalogue = {
  revision: number;
  source: string;
  defaultModel: string;
  defaultMode: string;
  defaultSpeed: string;
  models: Array<{ id: string; included: boolean; speeds: string[]; efforts: string[] }>;
  modes: Array<{ id: string; nativeId: string; kind: string }>;
  speedExposed: boolean;
  effortExposed: boolean;
  limitations: string[];
  schemaVersion: number;
};

export type TurnRecord = {
  id: string;
  sessionId: string;
  messageId: string;
  status: string;
  mode: string;
  modelId: string;
  modelSpeed?: string | null;
  modelEffort?: string | null;
  artifact?: PlanArtifactRef | null;
  prompt: string | null;
  resultText: string | null;
  errorSummary: string | null;
  usage: Record<string, unknown> | null;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  origin?: string | null;
  runId?: string | null;
  blockId?: string | null;
};

export type SessionQueue = {
  active: TurnRecord | null;
  pending: TurnRecord[];
  recovering?: TurnRecord[];
  cancelledUnsent: TurnRecord[];
  schemaVersion: number;
};

export type MessageAcceptance = {
  session: SessionRecord | null;
  message: TranscriptMessage | null;
  turn: TurnRecord | null;
  run?: WorkflowRunRecord | null;
};

export type InteractionOption = {
  id: string;
  label: string;
  description?: string;
};

export type InteractionQuestion = {
  id: string;
  question: string;
  explanation?: string;
  multiSelect: boolean;
  required: boolean;
  allowCustom: boolean;
  minSelect: number;
  maxSelect: number;
  defaultOptionId?: string;
  options: InteractionOption[];
};

export type PermissionOption = {
  optionId: string;
  kind: string;
  name: string;
};

export type InteractionSchema = {
  questions?: InteractionQuestion[];
  action?: string;
  tool?: string;
  path?: string;
  command?: string;
  reason?: string;
  options?: PermissionOption[];
  title?: string;
  planName?: string;
  planContent?: string;
  preview?: string;
  previewTruncated?: boolean;
  artifact?: {
    rootId: string;
    relativePath: string;
    contentHash: string;
    size: number;
  } | null;
  outcomes?: string[];
};

export type InteractionAnswer = {
  nativeRequestId?: string;
  answers?: Array<{ questionId: string; selectedOptionIds: string[]; customText: string | null }>;
  optionId?: string;
  decision?: string;
  outcome?: string;
  feedback?: string | null;
};

export type InteractionRecord = {
  id: string;
  sessionId: string;
  turnId: string;
  runId: string | null;
  kind: "question" | "permission" | "plan_review" | string;
  method: string;
  nativeRequestId: string;
  nativeSessionId: string;
  epoch: number;
  attempt: number;
  commandId?: string | null;
  fencingGeneration?: number | null;
  state: string;
  staleReason?: string | null;
  schema: InteractionSchema;
  answer: InteractionAnswer | null;
  revision: number;
  issuedAt: string;
  answeredAt: string | null;
  deliveredAt: string | null;
  acknowledgedAt: string | null;
};

export type InboxItem = {
  id: string;
  kind: string;
  title: string;
  sessionId: string;
  sessionTitle: string;
  projectId: string | null;
  projectName: string | null;
  scope: "project" | "global" | string;
  blockedReason: string | null;
  issuedAt: string;
  unread: boolean;
  interactionId: string | null;
  notificationId: string | null;
  state: string;
  href: string;
};

export type NotificationRecord = {
  id: string;
  sessionId: string;
  interactionId: string | null;
  kind: string;
  readStatus: string;
  safeText: string;
  createdAt: string;
  updatedAt: string;
};

export type PushPreferences = {
  nativeRequest: boolean;
  seriousFailure: boolean;
  quotaBlocked: boolean;
  workflowComplete: boolean;
  sessionComplete: boolean;
  workerOffline: boolean;
  includeSessionTitle: boolean;
  revision: number;
};

export type PushSubscriptionRecord = {
  id: string;
  authSessionId: string | null;
  endpointHost: string | null;
  active: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

export type PushStatus = {
  vapidConfigured: boolean;
  vapidPublicKey: string | null;
  preferences: PushPreferences;
  subscriptions: PushSubscriptionRecord[];
  inboxAuthoritative: boolean;
  phoneDeliveryClaimed: boolean;
  schemaVersion: number;
};

export type PushTestResult = {
  notificationId: string;
  subscriptionId: string;
  status: string;
  result: string | null;
  phoneDeliveryClaimed: boolean;
  schemaVersion: number;
};

export const PROJECT_FIXTURES = {
  projectA: {
    name: "New application",
    roots: [
      { relativePath: "NewApp", access: "read_write" as const, primary: true },
      { relativePath: "Payvora", access: "read_only" as const, primary: false },
      { relativePath: "Filevora", access: "read_only" as const, primary: false },
    ],
  },
  projectB: {
    name: "Cross-library refactor",
    roots: [
      { relativePath: "Payvora", access: "read_write" as const, primary: true },
      { relativePath: "Filevora", access: "read_write" as const, primary: false },
      { relativePath: "SharedUI", access: "read_write" as const, primary: false },
    ],
  },
};

export function isProjectRecord(value: unknown): value is ProjectRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.name === "string" && typeof data.revision === "number";
}

export function isProjectPage(value: unknown): value is CursorPage<ProjectRecord> {
  return isCursorPage(value);
}

export type CredentialProfile = {
  id: string;
  alias: string;
  providerProduct: string;
  method: string;
  maskedIdentifier: string;
  accountAllowanceRef: string | null;
  allowanceKnown: boolean;
  health: string;
  enabled: boolean;
  permittedModels: string[];
  allowFast: boolean;
  allowPaidThirdParty: boolean;
  priority: number;
  policyGroup: string | null;
  permitFailover?: boolean;
  retryOnConfirmedReset?: boolean;
  lastCheckAt: string | null;
  usage: Record<string, unknown> | null;
  resetAt: string | null;
  remainingQuotaStatus: string;
  blockedReason: string | null;
  revision: number;
};

export type CredentialBudget = {
  maxTurns: number | null;
  timeCapSeconds: number | null;
  maxParallelSessions: number;
  hardDollarCap: number | null;
  requirePreciseDollarCap: boolean;
  providerSpendingPolicy: string;
  providerSpendingNotes: string | null;
  officialDashboardUrl: string;
  crossAccountAggregation?: boolean;
  billedClass?: string;
  revision: number;
};

export type CredentialsData = {
  items: CredentialProfile[];
  nextCursor: string | null;
  allowances: {
    knownPools: Array<{ accountAllowanceRef: string; aliases: string[]; shared: boolean }>;
    unknownIdentityAliases: string[];
    unknownIdentityIsNotAFreshPool: boolean;
  };
  budget: CredentialBudget;
  usage: {
    remainingQuotaStatus: string;
    latestBilledClass: string;
    latestBilledAmount: number | null;
    tokens?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      reasoningTokens: number;
      totalTokens: number;
    };
    billedClasses?: Record<string, number>;
    source?: string | null;
    recordedAt?: string | null;
  };
  blockedReason: string | null;
  officialDashboardUrl: string;
  localManage: string;
  setupMode: string;
  manageRequests?: Array<{
    id: string;
    alias: string;
    action: string;
    status: string;
    createdAt: string;
  }>;
};

export function isSessionRecord(value: unknown): value is SessionRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.title === "string" && !!data.scopeSnapshot;
}

export function isCredentialsData(value: unknown): value is CredentialsData {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return Array.isArray(data.items) && !!data.budget && typeof data.officialDashboardUrl === "string";
}

export function isCredentialBudget(value: unknown): value is CredentialBudget {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.revision === "number" && typeof data.maxParallelSessions === "number";
}

export function isCredentialProfile(value: unknown): value is CredentialProfile {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.alias === "string" && typeof data.revision === "number";
}

export function isSessionPage(value: unknown): value is CursorPage<SessionRecord> {
  return isCursorPage(value);
}

export function isTranscriptPage(value: unknown): value is CursorPage<TranscriptMessage> {
  return isCursorPage(value);
}

export function isSessionQueue(value: unknown): value is SessionQueue {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return Array.isArray(data.pending) && Array.isArray(data.cancelledUnsent);
}

export function isMessageAcceptance(value: unknown): value is MessageAcceptance {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return !!data.message && (!!data.turn || !!data.run);
}

export function isWorkflowRunRecord(value: unknown): value is WorkflowRunRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.status === "string" && typeof data.version === "number";
}

export function isWorkflowRunPage(value: unknown): value is CursorPage<WorkflowRunRecord> {
  return isCursorPage(value);
}

export function isInteractionRecord(value: unknown): value is InteractionRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.sessionId === "string" && typeof data.kind === "string" && typeof data.nativeRequestId === "string";
}

export function isInteractionPage(value: unknown): value is CursorPage<InteractionRecord> {
  return isCursorPage(value);
}

export function isInboxPage(value: unknown): value is CursorPage<InboxItem> {
  return isCursorPage(value);
}

export function isNotificationRecord(value: unknown): value is NotificationRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.sessionId === "string" && typeof data.safeText === "string";
}

export function isNotificationPage(value: unknown): value is CursorPage<NotificationRecord> {
  return isCursorPage(value);
}

export function isPushStatus(value: unknown): value is PushStatus {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return (
    typeof data.vapidConfigured === "boolean" &&
    (data.vapidPublicKey === null || typeof data.vapidPublicKey === "string") &&
    !!data.preferences &&
    Array.isArray(data.subscriptions) &&
    data.inboxAuthoritative === true &&
    data.phoneDeliveryClaimed === false &&
    data.schemaVersion === SCHEMA_VERSION
  );
}

export function isPushSubscriptionRecord(value: unknown): value is PushSubscriptionRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.active === "boolean";
}

export function isPushPreferences(value: unknown): value is PushPreferences {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.revision === "number" && typeof data.nativeRequest === "boolean";
}

export function isPushTestResult(value: unknown): value is PushTestResult {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.notificationId === "string" && data.phoneDeliveryClaimed === false && typeof data.status === "string";
}

export type WorkflowInput = {
  name: string;
  type: "string" | "bool" | "number" | "array" | "object";
  required: boolean;
  default?: unknown;
};

export type WorkflowProgram = {
  schemaVersion: number;
  name?: string;
  description?: string;
  inputs: WorkflowInput[];
  blocks: Array<Record<string, unknown>>;
};

export type WorkflowDefinition = {
  id: string;
  name: string;
  description: string | null;
  currentVersion: number;
  enabled: boolean;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  draft?: WorkflowProgram;
};

export type WorkflowVersionRecord = {
  definitionId: string;
  version: number;
  schemaVersion: number;
  program: WorkflowProgram;
  createdAt: string;
};

export type WorkflowExport = {
  schemaVersion: number;
  definitionId: string;
  source: "draft" | "version";
  version: number;
  program: WorkflowProgram;
};

export type NativeComposerSelection = {
  kind: "native";
  mode: string;
};

export type WorkflowComposerSelection = {
  kind: "workflow";
  definitionId: string;
  version: number;
};

export type ComposerSelection = NativeComposerSelection | WorkflowComposerSelection;

export function isWorkflowDefinition(value: unknown): value is WorkflowDefinition {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return (
    typeof data.id === "string" &&
    typeof data.name === "string" &&
    typeof data.currentVersion === "number" &&
    typeof data.enabled === "boolean" &&
    typeof data.archived === "boolean" &&
    typeof data.revision === "number"
  );
}

export function isWorkflowPage(value: unknown): value is CursorPage<WorkflowDefinition> {
  return isCursorPage(value);
}

export function isWorkflowVersionRecord(value: unknown): value is WorkflowVersionRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.definitionId === "string" && typeof data.version === "number" && !!data.program && typeof data.program === "object";
}

export function isWorkflowExport(value: unknown): value is WorkflowExport {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.definitionId === "string" && (data.source === "draft" || data.source === "version") && !!data.program;
}

export function isWorkflowDeleted(value: unknown): value is { deleted: true; id: string } {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return data.deleted === true && typeof data.id === "string";
}

export type WorkflowValidateResult = {
  valid: boolean;
  errors: WorkflowIssue[];
  preview?: WorkflowPreview;
};

export function isWorkflowValidateResult(value: unknown): value is WorkflowValidateResult {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.valid === "boolean" && Array.isArray(data.errors);
}

export function encodeComposerSelection(selection: ComposerSelection): string {
  return selection.kind === "native" ? `native:${selection.mode}` : `workflow:${selection.definitionId}:${selection.version}`;
}

export type AttachmentRecord = {
  id: string;
  kind: string;
  displayName: string;
  byteSize: number;
  contentHash: string;
  mimeType: string;
  sessionId: string;
  rootId: string | null;
  relativePath: string | null;
  retentionStatus: string;
  preview: string | null;
  previewTruncated: boolean;
  revision: number;
  schemaVersion: number;
};

export type AttachmentListing = {
  sessionId: string;
  files: Array<{
    rootId: string;
    relativePath: string;
    displayName: string;
    byteSize: number;
    contentHash: string;
  }>;
  revision: number;
  schemaVersion: number;
};

export type TranscriptionJob = {
  id: string;
  sessionId: string;
  audioAttachmentId: string;
  draftRevision: number;
  cursorStart: number;
  cursorEnd: number;
  language: string;
  status: string;
  transcript: string | null;
  error: string | null;
  revision: number;
  sentToAgent: boolean;
  schemaVersion: number;
};

export type StorageLimits = {
  maxFileBytes: number;
  maxAudioBytes: number;
  maxAudioSeconds: number;
  maxAttachmentsPerSession: number;
  retentionHours: number;
  retainAudio: boolean;
  revision: number;
  hostUploadMaxBytes?: number;
  hostPostMaxBytes?: number;
  attachmentCount?: number;
  queuedTranscriptions?: number;
  unusedAttachments?: AttachmentRecord[];
  schemaVersion: number;
};

export function isAttachmentRecord(value: unknown): value is AttachmentRecord {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.displayName === "string" && typeof data.byteSize === "number" && data.schemaVersion === SCHEMA_VERSION;
}

export function isAttachmentListing(value: unknown): value is AttachmentListing {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.sessionId === "string" && Array.isArray(data.files) && data.schemaVersion === SCHEMA_VERSION;
}

export function isTranscriptionJob(value: unknown): value is TranscriptionJob {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.status === "string" && data.sentToAgent === false && data.schemaVersion === SCHEMA_VERSION;
}

export function isStorageLimits(value: unknown): value is StorageLimits {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.maxFileBytes === "number" && typeof data.revision === "number" && data.schemaVersion === SCHEMA_VERSION;
}

export function insertTranscriptAtCursor(options: {
  draft: string;
  transcript: string;
  cursorStart: number;
  cursorEnd: number;
  savedRevision: number;
  currentRevision: number;
  mode?: "insert" | "append";
}): { text: string; conflict: boolean } {
  if (options.savedRevision !== options.currentRevision && options.mode !== "insert" && options.mode !== "append") {
    return { text: options.draft, conflict: true };
  }
  if (options.mode === "append") {
    const spacer = options.draft === "" || options.draft.endsWith(" ") || options.draft.endsWith("\n") ? "" : " ";
    return { text: `${options.draft}${spacer}${options.transcript}`, conflict: false };
  }
  const start = Math.max(0, Math.min(options.cursorStart, options.draft.length));
  const end = Math.max(start, Math.min(options.cursorEnd, options.draft.length));
  return {
    text: `${options.draft.slice(0, start)}${options.transcript}${options.draft.slice(end)}`,
    conflict: false,
  };
}

export function decodeComposerSelection(value: string): ComposerSelection | null {
  if (value.startsWith("native:")) {
    const mode = value.slice("native:".length);
    return mode === "" ? null : { kind: "native", mode };
  }
  const match = /^workflow:([0-9a-f-]{36}):([1-9][0-9]*)$/i.exec(value);
  if (!match) return null;
  return { kind: "workflow", definitionId: match[1] ?? "", version: Number(match[2]) };
}
