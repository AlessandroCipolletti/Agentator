import { createHash, randomUUID } from "node:crypto";
import { classifyFailure, nextSafeRetryDelayMs } from "../retry/classify.js";

export type WorkerClientOptions = {
  baseUrl: string;
  workerId: string;
  secret: string;
  version: string;
};

function controlPlaneUrl(baseUrl: string, path: string): URL {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\//, ""), base);
}

export class ControlPlaneClient {
  constructor(private readonly options: WorkerClientOptions) {}

  async heartbeat(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/heartbeat", body, body.start !== true);
  }

  async inventory(folders: unknown[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/inventory", { folders }, false, 60000);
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

  async downloadAttachment(id: string): Promise<{ bytes: Buffer; hash: string; size: number }> {
    const response = await fetch(controlPlaneUrl(this.options.baseUrl, `/api/v1/worker/attachments/${id}`), {
      headers: this.headers(false),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      throw new Error(`Attachment download failed (${response.status})`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const computed = createHash("sha256").update(bytes).digest("hex");
    const header = (response.headers.get("X-Content-SHA256") ?? "").replace(/^sha256:/, "");
    const size = Number(response.headers.get("X-Content-Size") ?? bytes.length);
    if ((header !== "" && header !== computed) || size !== bytes.length) {
      throw new Error("attachment_mismatch");
    }
    return { bytes, hash: computed, size: bytes.length };
  }

  async markTranscriptionRunning(id: string): Promise<Record<string, unknown>> {
    return this.post(`/api/v1/worker/transcriptions/${id}/running`, {});
  }

  async publishAttachmentList(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/attachment-list", body);
  }

  async claimTranscription(): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/transcriptions/claim", {});
  }

  async completeTranscription(id: string, transcript: string): Promise<Record<string, unknown>> {
    return this.post(`/api/v1/worker/transcriptions/${id}/complete`, { transcript });
  }

  async failTranscription(id: string, reason: string): Promise<Record<string, unknown>> {
    return this.post(`/api/v1/worker/transcriptions/${id}/fail`, { reason });
  }

  private async get(path: string, retrySafe = false): Promise<Record<string, unknown>> {
    return this.request(() => fetch(controlPlaneUrl(this.options.baseUrl, path), {
      headers: this.headers(false),
      signal: AbortSignal.timeout(8000),
    }), retrySafe);
  }

  private async post(path: string, body: Record<string, unknown>, retrySafe = false, timeoutMs = 8000): Promise<Record<string, unknown>> {
    return this.request(() => fetch(controlPlaneUrl(this.options.baseUrl, path), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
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
