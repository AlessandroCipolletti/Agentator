import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { redact } from "./redact.mjs";

export function grokAgentArgs({ plan = false, model = "grok-4.7", extra = [] } = {}) {
  const args = ["--no-auto-update", "--no-memory", "--disable-web-search", "--model", model];
  if (plan) args.push("--permission-mode", "plan");
  else args.push("--permission-mode", "default");
  args.push(...extra);
  args.push("agent", "--no-leader", "stdio");
  return args;
}

export class AcpClient {
  constructor({ cwd, plan = false, model = "grok-4.7", extraArgs = [], onRequest, onNotification, env, command = "grok", args } = {}) {
    this.cwd = cwd;
    this.plan = plan;
    this.model = model;
    this.extraArgs = extraArgs;
    this.onRequest = onRequest;
    this.onNotification = onNotification;
    this.env = env;
    this.command = command;
    this.args = args;
    this.nextId = 1;
    this.pending = new Map();
    this.inbound = [];
    this.updates = [];
    this.proc = null;
    this.closed = false;
  }

  start() {
    this.proc = spawn(this.command, this.args ?? grokAgentArgs({ plan: this.plan, model: this.model, extra: this.extraArgs }), {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GROK_DISABLE_AUTOUPDATER: "1", GROK_MEMORY: "0", ...(this.env ?? {}) },
    });
    this.stderr = "";
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString();
    });
    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      this.exit = { code, signal };
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`ACP process exited code=${code} signal=${signal} stderr=${this.stderr.slice(-800)}`));
      }
      this.pending.clear();
    });
    const rl = createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => this.#onLine(line));
    return this;
  }

  #onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.inbound.push({ parseError: true, line: line.slice(0, 400) });
      return;
    }
    if (msg.method && msg.id !== undefined) {
      this.inbound.push(redact({ direction: "agent-request", id: msg.id, method: msg.method, params: msg.params }));
      Promise.resolve(this.#handleAgentRequest(msg)).catch((error) => {
        this.#write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(error.message ?? error) } });
      });
      return;
    }
    if (msg.method) {
      this.inbound.push(redact({ direction: "notification", method: msg.method, params: msg.params }));
      if (msg.method === "session/update") this.updates.push(redact(msg.params));
      this.onNotification?.(msg);
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message ?? "ACP error"), { rpc: msg.error, id: msg.id }));
      else waiter.resolve(msg.result);
    }
  }

  async #handleAgentRequest(msg) {
    if (this.onRequest) {
      const result = await this.onRequest(msg, this);
      if (result !== undefined) {
        this.#write({ jsonrpc: "2.0", id: msg.id, result });
        return;
      }
    }
    if (msg.method === "session/request_permission") {
      this.#write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: { outcome: "cancelled" } },
      });
      return;
    }
    if (msg.method === "elicitation/create") {
      this.#write({
        jsonrpc: "2.0",
        id: msg.id,
        result: { action: "cancel" },
      });
      return;
    }
    if (msg.method === "_x.ai/ask_user_question" || msg.method === "x.ai/ask_user_question") {
      this.#write({ jsonrpc: "2.0", id: msg.id, result: { outcome: "cancelled" } });
      return;
    }
    if (msg.method === "cursor/ask_question") {
      this.#write({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    if (
      msg.method === "_x.ai/exit_plan_mode" ||
      msg.method === "x.ai/exit_plan_mode" ||
      msg.method === "cursor/create_plan"
    ) {
      this.#write({ jsonrpc: "2.0", id: msg.id, result: { outcome: "abandoned" } });
      return;
    }
    this.#write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not handled: ${msg.method}` },
    });
  }

  #write(msg) {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(method, params, timeoutMs = 120000) {
    const id = this.nextId++;
    this.#write({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP timeout waiting for ${method} id=${id}`));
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

  notify(method, params) {
    this.#write({ jsonrpc: "2.0", method, params });
  }

  async initialize() {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        elicitation: { form: {}, url: {} },
      },
      clientInfo: { name: "agentator-step03-spike", version: "0.0.0" },
    });
  }

  async newSession(cwd = this.cwd) {
    return this.request("session/new", {
      cwd,
      mcpServers: [],
    });
  }

  async prompt(sessionId, text, timeoutMs = 180000) {
    const prompt = Array.isArray(text) ? text : [{ type: "text", text }];
    return this.request(
      "session/prompt",
      {
        sessionId,
        prompt,
      },
      timeoutMs,
    );
  }

  async close() {
    if (!this.proc || this.closed) return;
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, 3000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
