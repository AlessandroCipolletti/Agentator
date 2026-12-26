import { randomUUID } from "node:crypto";

export type WorkerClientOptions = {
  baseUrl: string;
  workerId: string;
  secret: string;
  version: string;
};

export class ControlPlaneClient {
  constructor(private readonly options: WorkerClientOptions) {}

  async heartbeat(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/heartbeat", body);
  }

  async inventory(folders: unknown[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/inventory", { folders });
  }

  async capabilities(snapshot: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/capabilities", snapshot);
  }

  async claim(epoch: number, limit: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/claim", { epoch, limit });
  }

  async renew(commandId: string, fencingGeneration: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/leases/renew", { commandId, fencingGeneration });
  }

  async control(cursor: number): Promise<Record<string, unknown>> {
    return this.get(`/api/v1/worker/control?cursor=${cursor}`);
  }

  async events(epoch: number, events: unknown[]): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/events", { epoch, events });
  }

  async reconcile(receipts: unknown[], epoch?: number): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/reconcile", epoch === undefined ? { receipts } : { receipts, epoch });
  }

  async artifacts(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.post("/api/v1/worker/artifacts", body);
  }

  private async get(path: string): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, this.options.baseUrl), {
      headers: this.headers(false),
    });
    return this.read(response);
  }

  private async post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, this.options.baseUrl), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(body),
    });
    return this.read(response);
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
      throw new Error(payload.error?.message ?? `Control plane request failed (${response.status})`);
    }
    return payload.data;
  }
}
