import {
  CSRF_HEADER,
  IDEMPOTENCY_HEADER,
  isApiEnvelope,
  isAuthDevicesData,
  isAuthSessionData,
  isHealthData,
  type AuthDevicesData,
  type AuthSessionData,
  type HealthData,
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

async function parseEnvelope<T>(response: Response, guard: (value: unknown) => value is T): Promise<T> {
  const payload: unknown = await response.json();
  if (!isApiEnvelope(payload)) {
    throw new Error("Response was not an envelope");
  }
  if (response.status === 401) {
    unauthorizedHandler?.();
  }
  if (!payload.ok || !guard(payload.data)) {
    const error = new Error(payload.ok ? "Response data was invalid" : payload.error.message);
    (error as Error & { status?: number; code?: string }).status = response.status;
    (error as Error & { status?: number; code?: string }).code = payload.ok ? "invalid" : payload.error.code;
    throw error;
  }
  return payload.data;
}

export async function fetchHealth(): Promise<HealthData> {
  const response = await fetch("/api/v1/health", { credentials: "include" });
  return parseEnvelope(response, isHealthData);
}

export async function fetchSession(): Promise<AuthSessionData> {
  const response = await fetch("/api/v1/auth/session", { credentials: "include" });
  const data = await parseEnvelope(response, isAuthSessionData);
  setCsrfToken(data.csrfToken ?? null);
  return data;
}

export async function login(password: string, deviceAlias: string): Promise<AuthSessionData> {
  const response = await fetch("/api/v1/auth/login", {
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
  const response = await fetch("/api/v1/auth/devices", { credentials: "include" });
  return parseEnvelope(response, isAuthDevicesData);
}

export async function revokeDevice(sessionId: string): Promise<void> {
  await mutate("/api/v1/auth/revoke", { sessionId });
}

export async function revokeAllDevices(): Promise<void> {
  await mutate("/api/v1/auth/revoke", { all: true });
  clearApiState();
}

async function mutate(path: string, body: Record<string, unknown>): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [IDEMPOTENCY_HEADER]: crypto.randomUUID(),
  };
  if (csrfToken) {
    headers[CSRF_HEADER] = csrfToken;
  }
  const response = await fetch(path, {
    method: "POST",
    credentials: "include",
    headers,
    body: JSON.stringify(body),
  });
  await parseEnvelope(response, (value): value is Record<string, unknown> => !!value && typeof value === "object");
}
