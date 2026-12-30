import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { sanitizeAgentEnv } from "../security/env.js";
import { DEFAULT_MODEL, type NativeMode } from "./types.js";

export type AcpRequestHandler = (message: {
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}) => Promise<unknown> | unknown;

export function grokLaunchModel(model: string, speed?: string): string {
  if (speed === "fast" && !model.includes("[")) return `${model}[fast=true]`;
  return model;
}

export function grokAgentArgs(options: {
  plan?: boolean;
  model?: string;
  speed?: string;
  effort?: string | null;
  sandbox?: string;
  extra?: string[];
} = {}): string[] {
  const args = ["--no-auto-update", "--no-memory", "--disable-web-search", "--model", grokLaunchModel(options.model ?? DEFAULT_MODEL, options.speed)];
  if (typeof options.effort === "string" && options.effort !== "") {
    args.push("--reasoning-effort", options.effort);
  }
  if (options.plan) args.push("--permission-mode", "plan");
  else args.push("--permission-mode", "default");
  if (options.sandbox) args.push("--sandbox", options.sandbox, "--trust");
  args.push(...(options.extra ?? []));
  args.push("agent", "--no-leader", "stdio");
  return args;
}

export class AcpClient {
  readonly cwd: string;
  readonly command: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  stderr = "";
  closed = false;
  exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  updates: unknown[] = [];
  inbound: unknown[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private proc: ChildProcessWithoutNullStreams | null = null;
  private onRequest?: AcpRequestHandler;
  private onNotification?: (message: { method: string; params?: unknown }) => void;
  private interactionWaiters = new Map<string, (result: unknown) => void>();

  constructor(options: {
    cwd: string;
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    onRequest?: AcpRequestHandler;
    onNotification?: (message: { method: string; params?: unknown }) => void;
  }) {
    this.cwd = options.cwd;
    this.command = options.command;
    this.args = options.args;
    this.env = options.env ?? sanitizeAgentEnv();
    this.onRequest = options.onRequest;
    this.onNotification = options.onNotification;
  }

  start(): this {
    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: this.env,
    });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
      if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000);
    });
    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      this.exit = { code, signal };
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`ACP process exited code=${code} signal=${signal}`));
      }
      this.pending.clear();
      for (const [, waiter] of this.interactionWaiters) {
        waiter(undefined);
      }
      this.interactionWaiters.clear();
    });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => this.onLine(line));
    return this;
  }

  async initialize(): Promise<unknown> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: {}, url: {} },
      },
      clientInfo: { name: "agentator-worker", version: "0.0.0" },
    });
  }

  async newSession(cwd = this.cwd): Promise<{ sessionId: string }> {
    const result = (await this.request("session/new", { cwd, mcpServers: [] })) as { sessionId?: string };
    if (!result?.sessionId) throw new Error("native_session_missing");
    return { sessionId: result.sessionId };
  }

  async loadSession(sessionId: string, cwd = this.cwd): Promise<unknown> {
    return this.request("session/load", { sessionId, cwd, mcpServers: [] });
  }

  async setMode(sessionId: string, mode: NativeMode): Promise<unknown> {
    const modeId = mode === "plan" ? "plan" : "default";
    return this.request("session/set_mode", { sessionId, modeId });
  }

  async prompt(sessionId: string, text: string, timeoutMs = 1_800_000, nativeFileRef?: string | null): Promise<Record<string, unknown>> {
    const prompt: Array<Record<string, string>> = [{ type: "text", text }];
    if (nativeFileRef) {
      prompt.push({ type: "resource_link", uri: nativeFileRef, name: "plan-artifact" });
    }
    return (await this.request("session/prompt", { sessionId, prompt }, timeoutMs)) as Record<string, unknown>;
  }

  async cancel(sessionId: string): Promise<unknown> {
    return this.request("session/cancel", { sessionId }, 15000);
  }

  request(method: string, params: unknown, timeoutMs = 120000): Promise<unknown> {
    const id = this.nextId++;
    this.write({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  answerInteraction(requestId: string, result: unknown): boolean {
    const waiter = this.interactionWaiters.get(requestId);
    if (!waiter) return false;
    this.interactionWaiters.delete(requestId);
    waiter(result);
    return true;
  }

  waitForInteraction(requestId: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.interactionWaiters.delete(requestId);
            resolve(undefined);
          }, timeoutMs)
        : null;
      this.interactionWaiters.set(requestId, (result) => {
        if (timer) clearTimeout(timer);
        resolve(result);
      });
    });
  }

  async close(): Promise<void> {
    if (!this.proc || this.closed) return;
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.proc?.kill("SIGKILL");
        resolve();
      }, 3000);
      this.proc?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      this.inbound.push({ parseError: true, line: line.slice(0, 400) });
      return;
    }
    if (msg.method && msg.id !== undefined) {
      this.inbound.push({ direction: "agent-request", id: msg.id, method: msg.method });
      Promise.resolve(this.handleAgentRequest({ id: msg.id, method: msg.method, params: msg.params })).catch((error: unknown) => {
        this.write({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: error instanceof Error ? error.message : "handler_failed" },
        });
      });
      return;
    }
    if (msg.method) {
      this.inbound.push({ direction: "notification", method: msg.method });
      if (msg.method === "session/update") this.updates.push(msg.params);
      this.onNotification?.({ method: msg.method, params: msg.params });
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!waiter) return;
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message ?? "ACP error"), { rpc: msg.error }));
      else waiter.resolve(msg.result);
    }
  }

  private async handleAgentRequest(msg: { id: number | string; method: string; params?: Record<string, unknown> }): Promise<void> {
    if (this.onRequest) {
      const result = await this.onRequest(msg);
      if (result !== undefined) {
        this.write({ jsonrpc: "2.0", id: msg.id, result });
        return;
      }
    }
    this.write({ jsonrpc: "2.0", id: msg.id, result: failClosedInteraction(msg.method) });
  }

  private write(msg: unknown): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }
}

export function failClosedInteraction(method: string): unknown {
  if (method === "session/request_permission") {
    return { outcome: { outcome: "cancelled" } };
  }
  if (method === "elicitation/create") {
    return { action: "cancel" };
  }
  if (method === "_x.ai/ask_user_question" || method === "x.ai/ask_user_question" || method === "cursor/ask_question") {
    return { outcome: "cancelled" };
  }
  if (method === "_x.ai/exit_plan_mode" || method === "x.ai/exit_plan_mode" || method === "cursor/create_plan") {
    return { outcome: "abandoned" };
  }
  return { outcome: { outcome: "cancelled" } };
}

export function interactionKind(method: string): string | null {
  if (method === "session/request_permission") return "permission";
  if (method === "_x.ai/ask_user_question" || method === "x.ai/ask_user_question" || method === "cursor/ask_question") {
    return "question";
  }
  if (method === "_x.ai/exit_plan_mode" || method === "x.ai/exit_plan_mode" || method === "cursor/create_plan") {
    return "plan_review";
  }
  if (method === "elicitation/create") return "elicitation";
  return null;
}
