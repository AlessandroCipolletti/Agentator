import {
  CSRF_HEADER,
  IDEMPOTENCY_HEADER,
  isApiEnvelope,
  isAuthDevicesData,
  isAuthSessionData,
  isCapabilityCatalogue,
  isCredentialBudget,
  isCredentialProfile,
  isCredentialsData,
  isChangesData,
  isFolderPage,
  isDiagnosticsData,
  isHealthData,
  isInboxPage,
  isInteractionPage,
  isInteractionRecord,
  isNotificationPage,
  isNotificationRecord,
  isPushPreferences,
  isPushStatus,
  isPushSubscriptionRecord,
  isPushTestResult,
  isProjectPage,
  isProjectRecord,
  isMessageAcceptance,
  isSessionPage,
  isSessionQueue,
  isSessionRecord,
  isTranscriptPage,
  isWorkspaceData,
  isWorkflowDefinition,
  isWorkflowDeleted,
  isWorkflowExport,
  isWorkflowPage,
  isWorkflowValidateResult,
  isWorkflowRunRecord,
  isWorkflowRunPage,
  isWorkflowVersionRecord,
  isAttachmentRecord,
  isAttachmentListing,
  isTranscriptionJob,
  isStorageLimits,
  type AuthDevicesData,
  type AuthSessionData,
  type CapabilityCatalogue,
  type CredentialBudget,
  type CredentialProfile,
  type CredentialsData,
  type ChangesData,
  type FolderInventoryItem,
  type DiagnosticsData,
  type HealthData,
  type CursorPage,
  type InboxItem,
  type InteractionRecord,
  type MessageAcceptance,
  type NotificationRecord,
  type PushPreferences,
  type PushStatus,
  type PushSubscriptionRecord,
  type PushTestResult,
  type ProjectRecord,
  type SessionQueue,
  type SessionRecord,
  type TranscriptMessage,
  type WorkspaceData,
  type WorkflowDefinition,
  type WorkflowExport,
  type WorkflowValidateResult,
  type WorkflowRunRecord,
  type WorkflowVersionRecord,
  type AttachmentRecord,
  type AttachmentListing,
  type TranscriptionJob,
  type StorageLimits,
} from "@agentator/contracts";

let csrfToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function clearApiState(): void {
  csrfToken = null;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function apiUrl(path: string): string {
  const base = import.meta.env.BASE_URL || "/";
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return `${prefix}${path.replace(/^\//, "")}`;
}

async function parseEnvelope<T>(response: Response, guard: (value: unknown) => value is T): Promise<T> {
  const payload: unknown = await response.json();
  if (!isApiEnvelope(payload)) {
    throw new Error("Response was not an envelope");
  }
  if (response.status === 401) {
    unauthorizedHandler?.();
  }
  if (response.status === 503 && payload.ok && guard(payload.data)) {
    return payload.data;
  }
  if (!payload.ok || !guard(payload.data)) {
    const error = new Error(payload.ok ? "Response data was invalid" : payload.error.message);
    (error as Error & { status?: number; code?: string; reason?: string }).status = response.status;
    (error as Error & { status?: number; code?: string; reason?: string }).code = payload.ok ? "invalid" : payload.error.code;
    const reason = !payload.ok && payload.error.details && typeof payload.error.details.reason === "string" ? payload.error.details.reason : undefined;
    if (reason) {
      (error as Error & { reason?: string }).reason = reason;
    }
    if (!payload.ok && payload.error.details) {
      (error as Error & { details?: unknown }).details = payload.error.details;
    }
    throw error;
  }
  return payload.data;
}

export async function fetchHealth(): Promise<HealthData> {
  const response = await fetch(apiUrl("/api/v1/health"), { credentials: "include" });
  return parseEnvelope(response, isHealthData);
}

export async function fetchDiagnostics(): Promise<DiagnosticsData> {
  const response = await fetch(apiUrl("/api/v1/diagnostics"), { credentials: "include" });
  return parseEnvelope(response, isDiagnosticsData);
}

export async function fetchSession(): Promise<AuthSessionData> {
  const response = await fetch(apiUrl("/api/v1/auth/session"), { credentials: "include" });
  const data = await parseEnvelope(response, isAuthSessionData);
  setCsrfToken(data.csrfToken ?? null);
  return data;
}

export async function login(password: string, deviceAlias: string): Promise<AuthSessionData> {
  const response = await fetch(apiUrl("/api/v1/auth/login"), {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      [IDEMPOTENCY_HEADER]: crypto.randomUUID(),
    },
    body: JSON.stringify({ password, deviceAlias }),
  });
  const data = await parseEnvelope(response, isAuthSessionData);
  setCsrfToken(data.csrfToken ?? null);
  return data;
}

export async function logout(): Promise<void> {
  await mutate("/api/v1/auth/logout", {});
  clearApiState();
}

export async function fetchDevices(): Promise<AuthDevicesData> {
  const response = await fetch(apiUrl("/api/v1/auth/devices"), { credentials: "include" });
  return parseEnvelope(response, isAuthDevicesData);
}

export async function revokeDevice(sessionId: string): Promise<void> {
  await mutate("/api/v1/auth/revoke", { sessionId });
}

export async function revokeAllDevices(): Promise<void> {
  await mutate("/api/v1/auth/revoke", { all: true });
  clearApiState();
}

export async function fetchCapabilities(): Promise<CapabilityCatalogue> {
  const response = await fetch(apiUrl("/api/v1/capabilities"), { credentials: "include" });
  return parseEnvelope(response, isCapabilityCatalogue);
}

export async function fetchCredentials(): Promise<CredentialsData> {
  const response = await fetch(apiUrl("/api/v1/credentials"), { credentials: "include" });
  return parseEnvelope(response, isCredentialsData);
}

export async function patchCredentialPolicy(id: string, body: Record<string, unknown>): Promise<CredentialProfile> {
  return mutateJson(`/api/v1/credentials/${id}/policy`, body, isCredentialProfile, "PATCH");
}

export async function patchCredentialBudget(body: Record<string, unknown>): Promise<CredentialBudget> {
  return mutateJson("/api/v1/credentials/budget", body, isCredentialBudget, "PATCH");
}

export async function queueCredentialManage(body: Record<string, unknown>): Promise<{ id: string; alias: string; action: string; status: string }> {
  return mutateJson("/api/v1/credentials/manage-request", body, isCredentialManageRequest);
}

function isCredentialManageRequest(value: unknown): value is { id: string; alias: string; action: string; status: string } {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return typeof data.id === "string" && typeof data.alias === "string" && typeof data.action === "string" && typeof data.status === "string";
}

export async function fetchWorkspace(): Promise<WorkspaceData> {
  const response = await fetch(apiUrl("/api/v1/workspace"), { credentials: "include" });
  return parseEnvelope(response, isWorkspaceData);
}

export async function fetchFolders(): Promise<FolderInventoryItem[]> {
  const items: FolderInventoryItem[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const query = after ? `?after=${encodeURIComponent(after)}&limit=100` : "?limit=100";
    const response = await fetch(apiUrl(`/api/v1/workspace/folders${query}`), { credentials: "include" });
    const result = await parseEnvelope(response, isFolderPage);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function refreshWorkspace(expectedRevision?: number): Promise<void> {
  await mutate("/api/v1/workspace/refresh", expectedRevision === undefined ? {} : { expectedRevision });
}

export async function fetchChanges(after: number): Promise<ChangesData> {
  const response = await fetch(apiUrl(`/api/v1/changes?after=${after}`), { credentials: "include" });
  return parseEnvelope(response, isChangesData);
}

export async function fetchProjectPage(archive = "active", after?: string | null): Promise<CursorPage<ProjectRecord>> {
  const query = new URLSearchParams({ archive, limit: "20" });
  if (after) query.set("after", after);
  const response = await fetch(apiUrl(`/api/v1/projects?${query.toString()}`), { credentials: "include" });
  return parseEnvelope(response, isProjectPage);
}

export async function fetchProjects(archive = "active"): Promise<ProjectRecord[]> {
  const items: ProjectRecord[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const result = await fetchProjectPage(archive, after);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function fetchProject(id: string): Promise<ProjectRecord> {
  const response = await fetch(apiUrl(`/api/v1/projects/${id}`), { credentials: "include" });
  return parseEnvelope(response, isProjectRecord);
}

export async function createProject(body: Record<string, unknown>): Promise<ProjectRecord> {
  return mutateJson("/api/v1/projects", body, isProjectRecord);
}

export async function patchProject(id: string, body: Record<string, unknown>): Promise<ProjectRecord> {
  return mutateJson(`/api/v1/projects/${id}`, body, isProjectRecord, "PATCH");
}

export async function fetchSessionPage(query: string): Promise<CursorPage<SessionRecord>> {
  const response = await fetch(apiUrl(`/api/v1/sessions?${query}`), { credentials: "include" });
  return parseEnvelope(response, isSessionPage);
}

export async function fetchSessions(query: string): Promise<SessionRecord[]> {
  const items: SessionRecord[] = [];
  let after: string | null = null;
  const params = new URLSearchParams(query);
  if (!params.has("limit")) params.set("limit", "20");
  for (let page = 0; page < 20; page += 1) {
    if (after) params.set("after", after);
    const result = await fetchSessionPage(params.toString());
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function fetchConversation(id: string): Promise<SessionRecord> {
  const response = await fetch(apiUrl(`/api/v1/sessions/${id}`), { credentials: "include" });
  return parseEnvelope(response, isSessionRecord);
}

export async function createSession(body: Record<string, unknown>): Promise<SessionRecord> {
  return mutateJson("/api/v1/sessions", body, isSessionRecord);
}

export async function patchSession(id: string, body: Record<string, unknown>): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${id}`, body, isSessionRecord, "PATCH");
}

export async function fetchMessages(sessionId: string, after?: string | null): Promise<CursorPage<TranscriptMessage>> {
  const params = new URLSearchParams({ limit: "50" });
  if (after) params.set("after", after);
  const response = await fetch(apiUrl(`/api/v1/sessions/${sessionId}/messages?${params}`), { credentials: "include" });
  return parseEnvelope(response, isTranscriptPage);
}

export async function fetchAllMessages(sessionId: string): Promise<TranscriptMessage[]> {
  const items: TranscriptMessage[] = [];
  let after: string | null = null;
  for (let page = 0; page < 40; page += 1) {
    const result = await fetchMessages(sessionId, after);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function fetchQueue(sessionId: string): Promise<SessionQueue> {
  const response = await fetch(apiUrl(`/api/v1/sessions/${sessionId}/queue`), { credentials: "include" });
  return parseEnvelope(response, isSessionQueue);
}

export async function sendMessage(sessionId: string, body: Record<string, unknown>, idempotencyKey: string): Promise<MessageAcceptance> {
  return mutateJson(`/api/v1/sessions/${sessionId}/messages`, body, isMessageAcceptance, "POST", idempotencyKey);
}

export async function pauseSession(sessionId: string, expectedSessionRevision: number): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/pause`, { expectedSessionRevision }, isSessionRecord);
}

export async function resumeSession(sessionId: string, expectedSessionRevision: number): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/resume`, { expectedSessionRevision }, isSessionRecord);
}

export async function rehydrateSession(sessionId: string, expectedRevision: number, profileAlias: string): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/rehydrate`, { expectedRevision, profileAlias }, isSessionRecord);
}

export async function recoverSession(
  sessionId: string,
  action: string,
  expectedSessionRevision: number,
): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/recover`, { action, expectedSessionRevision }, isSessionRecord);
}

export async function approveDirtyBaseline(sessionId: string, expectedSessionRevision: number): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/approve-dirty-baseline`, { expectedSessionRevision }, isSessionRecord);
}

export async function cancelSession(sessionId: string, body: Record<string, unknown>): Promise<SessionRecord> {
  return mutateJson(`/api/v1/sessions/${sessionId}/cancel`, body, isSessionRecord);
}

export async function queueWorkspaceMutation(kind: "create-folder" | "clone", body: Record<string, unknown>): Promise<void> {
  await mutate(`/api/v1/workspace/${kind}`, body);
}

export async function fetchInteractions(query: string): Promise<CursorPage<InteractionRecord>> {
  const response = await fetch(apiUrl(`/api/v1/interactions?${query}`), { credentials: "include" });
  return parseEnvelope(response, isInteractionPage);
}

export async function fetchAllInteractions(sessionId: string): Promise<InteractionRecord[]> {
  const items: InteractionRecord[] = [];
  let after: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ sessionId, limit: "50" });
    if (after) params.set("after", after);
    const result = await fetchInteractions(params.toString());
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function answerInteraction(
  id: string,
  body: Record<string, unknown>,
  idempotencyKey: string,
): Promise<InteractionRecord> {
  return mutateJson(`/api/v1/interactions/${id}/answer`, body, isInteractionRecord, "POST", idempotencyKey);
}

export async function fetchInboxPage(after?: string | null): Promise<CursorPage<InboxItem>> {
  const params = new URLSearchParams({ limit: "50" });
  if (after) params.set("after", after);
  const response = await fetch(apiUrl(`/api/v1/inbox?${params}`), { credentials: "include" });
  return parseEnvelope(response, isInboxPage);
}

export async function fetchInbox(): Promise<InboxItem[]> {
  const items: InboxItem[] = [];
  let after: string | null = null;
  for (let page = 0; page < 500; page += 1) {
    const result = await fetchInboxPage(after);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function fetchNotifications(unread = false): Promise<NotificationRecord[]> {
  const items: NotificationRecord[] = [];
  let after: string | null = null;
  for (let page = 0; page < 500; page += 1) {
    const params = new URLSearchParams({ limit: "50" });
    if (unread) params.set("unread", "1");
    if (after) params.set("after", after);
    const response = await fetch(apiUrl(`/api/v1/notifications?${params}`), { credentials: "include" });
    const result = await parseEnvelope(response, isNotificationPage);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function markNotificationRead(id: string): Promise<NotificationRecord> {
  return mutateJson(`/api/v1/notifications/${id}/read`, {}, isNotificationRecord);
}

export async function fetchPushStatus(): Promise<PushStatus> {
  const response = await fetch(apiUrl("/api/v1/push"), { credentials: "include" });
  return parseEnvelope(response, isPushStatus);
}

export async function registerPushSubscription(body: {
  endpoint?: string;
  keys?: { p256dh?: string; auth?: string };
  userAgent?: string;
}): Promise<PushSubscriptionRecord> {
  return mutateJson("/api/v1/push/subscriptions", body, isPushSubscriptionRecord);
}

export async function deletePushSubscription(id: string): Promise<PushSubscriptionRecord> {
  return mutateJson(`/api/v1/push/subscriptions/${id}`, {}, isPushSubscriptionRecord, "DELETE");
}

export async function testPush(): Promise<PushTestResult> {
  return mutateJson("/api/v1/push/test", {}, isPushTestResult);
}

export async function patchPushPreferences(body: Record<string, unknown>): Promise<PushPreferences> {
  return mutateJson("/api/v1/push/preferences", body, isPushPreferences, "PATCH");
}

export async function fetchWorkflowPage(query: string): Promise<CursorPage<WorkflowDefinition>> {
  const response = await fetch(apiUrl(`/api/v1/workflows?${query}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowPage);
}

export async function fetchWorkflows(query: string): Promise<WorkflowDefinition[]> {
  const items: WorkflowDefinition[] = [];
  let after: string | null = null;
  const params = new URLSearchParams(query);
  if (!params.has("limit")) params.set("limit", "100");
  for (let page = 0; page < 50; page += 1) {
    if (after) params.set("after", after);
    const result = await fetchWorkflowPage(params.toString());
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function fetchWorkflow(id: string): Promise<WorkflowDefinition> {
  const response = await fetch(apiUrl(`/api/v1/workflows/${id}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowDefinition);
}

export async function createWorkflow(body: Record<string, unknown>, idempotencyKey?: string): Promise<WorkflowDefinition> {
  return mutateJson("/api/v1/workflows", body, isWorkflowDefinition, "POST", idempotencyKey);
}

export async function patchWorkflow(id: string, body: Record<string, unknown>): Promise<WorkflowDefinition> {
  return mutateJson(`/api/v1/workflows/${id}`, body, isWorkflowDefinition, "PATCH");
}

export async function duplicateWorkflow(id: string): Promise<WorkflowDefinition> {
  return mutateJson(`/api/v1/workflows/${id}/duplicate`, {}, isWorkflowDefinition);
}

export async function deleteWorkflow(id: string): Promise<{ deleted: true; id: string }> {
  return mutateJson(`/api/v1/workflows/${id}`, {}, isWorkflowDeleted, "DELETE");
}

export async function fetchWorkflowVersion(id: string, version: number): Promise<WorkflowVersionRecord> {
  const response = await fetch(apiUrl(`/api/v1/workflows/${id}/versions/${version}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowVersionRecord);
}

export async function exportWorkflow(id: string, source: "draft" | "version" = "draft", version?: number): Promise<WorkflowExport> {
  const params = new URLSearchParams({ source });
  if (version !== undefined) params.set("version", String(version));
  const response = await fetch(apiUrl(`/api/v1/workflows/${id}/export?${params}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowExport);
}

export async function importWorkflow(body: Record<string, unknown>): Promise<WorkflowDefinition> {
  return mutateJson("/api/v1/workflows/import", body, isWorkflowDefinition);
}

export async function validateWorkflow(body: Record<string, unknown>): Promise<WorkflowValidateResult> {
  return mutateJson("/api/v1/workflows/validate", body, isWorkflowValidateResult);
}

export async function fetchWorkflowRun(id: string): Promise<WorkflowRunRecord> {
  const response = await fetch(apiUrl(`/api/v1/workflow-runs/${id}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowRunRecord);
}

export async function fetchWorkflowRunPage(definitionId: string, after?: string | null): Promise<CursorPage<WorkflowRunRecord>> {
  const params = new URLSearchParams({ limit: "100" });
  if (after) params.set("after", after);
  const response = await fetch(apiUrl(`/api/v1/workflows/${definitionId}/runs?${params}`), { credentials: "include" });
  return parseEnvelope(response, isWorkflowRunPage);
}

export async function fetchWorkflowRuns(definitionId: string): Promise<WorkflowRunRecord[]> {
  const items: WorkflowRunRecord[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const result = await fetchWorkflowRunPage(definitionId, after);
    items.push(...result.items);
    if (!result.nextCursor) break;
    after = result.nextCursor;
  }
  return items;
}

export async function pauseWorkflowRun(id: string, expectedRevision: number): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/pause`, { expectedRevision }, isWorkflowRunRecord);
}

export async function resumeWorkflowRun(
  id: string,
  expectedRevision: number,
  extra: Record<string, unknown> = {},
): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/resume`, { expectedRevision, ...extra }, isWorkflowRunRecord);
}

export async function cancelWorkflowRun(
  id: string,
  expectedRevision: number,
  extra: Record<string, unknown> = {},
): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/cancel`, { expectedRevision, ...extra }, isWorkflowRunRecord);
}

export async function answerWorkflowRun(id: string, decision: string, expectedRevision: number): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/answer`, { decision, expectedRevision }, isWorkflowRunRecord);
}

export async function previewWorkflowRun(
  id: string,
  body: { expectedRevision: number; relativePath: string; contentHash?: string; rootId?: string },
): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/preview`, body, isWorkflowRunRecord);
}

export async function insertPausedWorkflowRun(
  id: string,
  body: { expectedRevision: number; text: string; clientMessageId: string },
): Promise<WorkflowRunRecord> {
  return mutateJson(`/api/v1/workflow-runs/${id}/insert`, body, isWorkflowRunRecord);
}

export async function uploadAttachment(
  sessionId: string,
  file: File,
  onProgress?: (ratio: number) => void,
): Promise<AttachmentRecord> {
  const body = new FormData();
  body.set("sessionId", sessionId);
  body.set("file", file);
  const headers: Record<string, string> = {
    [IDEMPOTENCY_HEADER]: crypto.randomUUID(),
  };
  if (csrfToken) headers[CSRF_HEADER] = csrfToken;
  const payload = await new Promise<unknown>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", apiUrl("/api/v1/attachments"));
    request.withCredentials = true;
    for (const [name, value] of Object.entries(headers)) {
      request.setRequestHeader(name, value);
    }
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
    };
    request.onload = () => {
      try {
        resolve(JSON.parse(request.responseText));
      } catch {
        reject(new Error("Upload failed"));
      }
    };
    request.onerror = () => reject(new Error("Upload failed"));
    request.send(body);
  });
  if (!isApiEnvelope(payload) || !payload.ok || !isAttachmentRecord(payload.data)) {
    const message = isApiEnvelope(payload) && !payload.ok ? payload.error.message : "Upload failed";
    throw new Error(message);
  }
  return payload.data;
}

export async function fetchAttachment(id: string): Promise<AttachmentRecord> {
  const response = await fetch(apiUrl(`/api/v1/attachments/${id}`), { credentials: "include" });
  return parseEnvelope(response, isAttachmentRecord);
}

export async function deleteAttachment(id: string): Promise<AttachmentRecord> {
  return mutateJson(`/api/v1/attachments/${id}`, {}, isAttachmentRecord, "DELETE");
}

export async function attachLocalFile(body: Record<string, unknown>): Promise<AttachmentRecord> {
  return mutateJson("/api/v1/attachments/local", body, isAttachmentRecord);
}

export async function requestLocalFileList(sessionId: string): Promise<Record<string, unknown>> {
  return mutateJson("/api/v1/attachments/local-list", { sessionId }, (value): value is Record<string, unknown> => !!value && typeof value === "object");
}

export async function fetchLocalFileList(sessionId: string): Promise<AttachmentListing> {
  const response = await fetch(apiUrl(`/api/v1/attachments/local-list?sessionId=${encodeURIComponent(sessionId)}`), { credentials: "include" });
  return parseEnvelope(response, isAttachmentListing);
}

export async function requestAttachmentPreview(id: string): Promise<Record<string, unknown>> {
  return mutateJson(`/api/v1/attachments/${id}/preview`, {}, (value): value is Record<string, unknown> => !!value && typeof value === "object");
}

export async function createTranscription(body: Record<string, unknown>): Promise<TranscriptionJob> {
  return mutateJson("/api/v1/transcriptions", body, isTranscriptionJob);
}

export async function fetchTranscription(id: string): Promise<TranscriptionJob> {
  const response = await fetch(apiUrl(`/api/v1/transcriptions/${id}`), { credentials: "include" });
  return parseEnvelope(response, isTranscriptionJob);
}

export async function cancelTranscription(id: string): Promise<TranscriptionJob> {
  return mutateJson(`/api/v1/transcriptions/${id}/cancel`, {}, isTranscriptionJob);
}

export async function retryTranscription(id: string): Promise<TranscriptionJob> {
  return mutateJson(`/api/v1/transcriptions/${id}/retry`, {}, isTranscriptionJob);
}

export async function fetchStorageLimits(): Promise<StorageLimits> {
  const response = await fetch(apiUrl("/api/v1/storage-limits"), { credentials: "include" });
  return parseEnvelope(response, isStorageLimits);
}

export async function patchStorageLimits(body: Record<string, unknown>): Promise<StorageLimits> {
  return mutateJson("/api/v1/storage-limits", body, isStorageLimits, "PATCH");
}

async function mutate(path: string, body: Record<string, unknown>, method = "POST"): Promise<void> {
  await mutateJson(path, body, (value): value is Record<string, unknown> => !!value && typeof value === "object", method);
}

async function mutateJson<T>(
  path: string,
  body: Record<string, unknown>,
  guard: (value: unknown) => value is T,
  method = "POST",
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [IDEMPOTENCY_HEADER]: idempotencyKey ?? crypto.randomUUID(),
  };
  if (csrfToken) {
    headers[CSRF_HEADER] = csrfToken;
  }
  const response = await fetch(apiUrl(path), {
    method,
    credentials: "include",
    headers,
    body: JSON.stringify(body),
  });
  return parseEnvelope(response, guard);
}
