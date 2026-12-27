import { randomUUID } from "node:crypto";
import { classifyFailure, nextSafeRetryDelayMs } from "../retry/classify.js";

export type WorkerClientOptions = {
  baseUrl: string;
  workerId: string;
  secret: string;
  version: string;
};

export class ControlPlaneClient {
  constructor(private readonly options: WorkerClientOptions) {}

  async heartbeat(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/heartbeat", body, body.start !== true);
  }

  async inventory(folders: unknown[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/inventory", { folders });
  }

  async capabilities(snapshot: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/capabilities", snapshot);
  }

  async credentialStatus(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/credential-status", payload);
  }

  async ackCredentialManage(ids: string[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/credential-manage-ack", { ids });
  }

  async claim(epoch: number, limit: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/claim", { epoch, limit });
  }

  async renew(commandId: string, fencingGeneration: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/leases/renew", { commandId, fencingGeneration });
  }

  async control(cursor: number): Promise<Record<string, unknown>> {
    return this.get(`/api/v1/worker/control?cursor=${cursor}`, true);
  }

  async events(epoch: number, events: unknown[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/events", { epoch, events }, true);
  }

  async reconcile(receipts: unknown[], epoch?: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/reconcile", epoch === undefined ? { receipts } : { receipts, epoch }, true);
  }

  async artifacts(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/artifacts", body);
  }

  private async get(path: string, retrySafe = false): Promise<Record<string, unknown>> {
    return this.request(() => fetch(new URL(path, this.options.baseUrl), {
      headers: this.headers(false),
      signal: AbortSignal.timeout(8000),
    }), retrySafe);
  }

  private async post(path: string, body: Record<string, unknown>, retrySafe = false): Promise<Record<string, unknown>> {
    return this.request(() => fetch(new URL(path, this.options.baseUrl), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    }), retrySafe);
  }

  private async request(send: () => Promise<Response>, retrySafe: boolean): Promise<Record<string, unknown>> {
    let attempt = 0;
    while (true) {
      try {
        const response = await send();
        return await this.read(response);
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown";
        const statusMatch = message.match(/\((\d+)\)/);
        const classified = classifyFailure({
          status: statusMatch ? Number(statusMatch[1]) : null,
          message,
        });
        const delay = retrySafe ? nextSafeRetryDelayMs(attempt, classified) : null;
        if (delay === null || attempt >= 3) throw error;
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private headers(mutation: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.secret}`,
      "X-Worker-Id": this.options.workerId,
      "X-Worker-Version": this.options.version,
    };
    if (mutation) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = randomUUID();
    }
    return headers;
  }

  private async read(response: Response): Promise<Record<string, unknown>> {
    const payload = (await response.json()) as { ok?: boolean; data?: Record<string, unknown>; error?: { message?: string } };
    if (!response.ok || payload.ok !== true || !payload.data) {
      throw new Error(`${payload.error?.message ?? "Control plane request failed"} (${response.status})`);
    }
    return payload.data;
  }
}
