import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { authorizedCredentialRef, resolveGrokExecutable, sanitizeAgentEnv } from "../security/env.js";
import type { WorkerJournal } from "../journal/sqlite.js";
import { AcpClient, grokAgentArgs, interactionKind } from "./acp-client.js";
import { boundDiagnostic, classifyStopReason, collectAssistantText, extractUsage } from "./normalize.js";
import { permissionLaunchArgs, writeSandboxProfile } from "./scope-guard.js";
import {
  AUTH_IDENTITY_REF,
  DEFAULT_MODEL,
  PINNED_GROK_VERSION,
  SIGNED_OFF_ADAPTER,
  type CancelResult,
  type CapabilityReport,
  type CodingAgentAdapter,
  type CreateNativeSession,
  type InteractionReceipt,
  type NativeInteractionResponse,
  type NativeMode,
  type NativeSessionRef,
  type NormalizedAgentEvent,
  type ReconcileResult,
  type ResolvedScope,
  type TurnInput,
} from "./types.js";

type LiveSession = {
  client: AcpClient;
  nativeSessionId: string;
  dispatchId: string | null;
  cancelled: boolean;
  interaction: boolean;
  waitForAnswers: boolean;
  pendingEvents: NormalizedAgentEvent[];
  planContent: string | null;
};

type ClientFlags = {
  cancelled: boolean;
  interaction: boolean;
};

export class GrokAcpAdapter implements CodingAgentAdapter {
  private readonly live = new Map<string, LiveSession>();
  private readonly flags = new WeakMap<AcpClient, ClientFlags>();

  constructor(
    private readonly journal: WorkerJournal,
    private readonly hostEnv: NodeJS.ProcessEnv = process.env,
    private readonly waitForAnswers = false,
    private readonly answerDir: string | null = null,
  ) {}

  async probe(_profileId: string): Promise<CapabilityReport> {
    try {
      const command = resolveGrokExecutable(this.hostEnv);
      const version = readGrokVersion(command, this.hostEnv);
      if (!version.includes(PINNED_GROK_VERSION)) {
        return blocked("adapter_version", version);
      }
      if (!existsSync(join(homedir(), ".grok", "auth.json"))) {
        return blocked("auth_failure", version);
      }
      authorizedCredentialRef(AUTH_IDENTITY_REF);
      return {
        adapter: SIGNED_OFF_ADAPTER,
        version,
        available: true,
        authenticated: true,
        blockedReason: null,
        models: ["grok-4.7", "grok-4.6"],
        modes: ["agent", "plan"],
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "adapter_unavailable";
      return blocked(reason, "unknown");
    }
  }

  async createSession(input: CreateNativeSession): Promise<NativeSessionRef> {
    authorizedCredentialRef(input.credentialRef);
    await this.ensureReady();
    writeSandboxProfile(input.scope);
    const client = this.spawn(input.scope, input.model, input.mode);
    try {
      await client.initialize();
      const created = await client.newSession(input.scope.cwd);
      await this.applyMode(client, created.sessionId, input.mode);
      const ref = this.ref(input.appSessionId, created.sessionId);
      this.journal.rememberNativeSession(ref);
      this.live.set(input.appSessionId, {
        client,
        nativeSessionId: created.sessionId,
        dispatchId: null,
        cancelled: false,
        interaction: false,
        waitForAnswers: this.waitForAnswers,
        pendingEvents: [],
        planContent: null,
      });
      return ref;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  async resumeSession(
    ref: NativeSessionRef,
    scope: ResolvedScope,
    mode: NativeMode = "agent",
    model = DEFAULT_MODEL,
  ): Promise<NativeSessionRef> {
    authorizedCredentialRef(ref.authIdentityRef);
    await this.ensureReady();
    const stored = this.journal.nativeSession(ref.appSessionId);
    if (!stored || stored.nativeSessionId !== ref.nativeSessionId) {
      throw new Error("native_session_unrestorable");
    }
    writeSandboxProfile(scope);
    const existing = this.live.get(ref.appSessionId);
    if (existing && existing.nativeSessionId === ref.nativeSessionId && !existing.client.closed) {
      return ref;
    }
    if (existing) await existing.client.close();
    const client = this.spawn(scope, model, mode);
    try {
      await client.initialize();
      await client.loadSession(ref.nativeSessionId, scope.cwd);
      await this.applyMode(client, ref.nativeSessionId, mode);
      this.live.set(ref.appSessionId, {
        client,
        nativeSessionId: ref.nativeSessionId,
        dispatchId: null,
        cancelled: false,
        interaction: false,
        waitForAnswers: this.waitForAnswers,
        pendingEvents: [],
        planContent: null,
      });
      this.journal.rememberNativeSession(ref);
      return ref;
    } catch {
      await client.close();
      throw new Error("native_session_unrestorable");
    }
  }

  async *sendTurn(ref: NativeSessionRef, input: TurnInput): AsyncIterable<NormalizedAgentEvent> {
    const live = this.live.get(ref.appSessionId);
    if (!live || live.nativeSessionId !== ref.nativeSessionId) {
      yield { type: "turn_failed", error: "native_session_missing", retryable: false };
      return;
    }
    live.dispatchId = input.dispatchId;
    live.cancelled = false;
    live.interaction = false;
    live.pendingEvents = [];
    this.journal.rememberDispatchNative(input.dispatchId, ref.nativeSessionId);
    yield { type: "turn_started", dispatchId: input.dispatchId, nativeSessionId: ref.nativeSessionId };
    const before = live.client.updates.length;
    let promptSent = false;
    try {
      await this.applyMode(live.client, ref.nativeSessionId, input.mode);
      promptSent = true;
      let promptDone = false;
      const promptPromise = live.client.prompt(ref.nativeSessionId, input.prompt, 180000, input.nativeFileRef).finally(() => {
        promptDone = true;
      });
      while (!promptDone) {
        while (live.pendingEvents.length > 0) {
          yield live.pendingEvents.shift() as NormalizedAgentEvent;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const result = await promptPromise;
      while (live.pendingEvents.length > 0) {
        yield live.pendingEvents.shift() as NormalizedAgentEvent;
      }
      const text = collectAssistantText(live.client.updates.slice(before)).slice(0, 8000);
      const stopReason = typeof result.stopReason === "string" ? result.stopReason : null;
      const usage = extractUsage(result);
      yield { type: "final_response", text: text === "" ? null : text, stopReason };
      yield { type: "usage_reported", usage };
      const status = classifyStopReason(stopReason, {
        cancelled: live.cancelled,
        interaction: live.interaction && !live.waitForAnswers,
      });
      if (status === "cancelled") yield { type: "turn_cancelled", stopReason };
      else if (status === "uncertain") {
        yield { type: "turn_uncertain", error: live.interaction ? "interaction_unanswered" : "ambiguous_stop" };
      } else if (status === "succeeded") yield { type: "turn_succeeded", stopReason };
      else yield { type: "turn_failed", error: stopReason ?? "turn_failed", retryable: false };
    } catch (error) {
      while (live.pendingEvents.length > 0) {
        yield live.pendingEvents.shift() as NormalizedAgentEvent;
      }
      const message = error instanceof Error ? error.message : "transport_lost";
      if (live.cancelled) {
        yield { type: "turn_cancelled", stopReason: "cancelled" };
      } else if (promptSent) {
        yield { type: "turn_uncertain", error: boundDiagnostic(message) };
      } else {
        yield { type: "turn_failed", error: boundDiagnostic(message), retryable: true };
      }
    }
  }

  async inspectTurn(ref: NativeSessionRef, dispatchId: string): Promise<ReconcileResult> {
    const live = this.live.get(ref.appSessionId);
    if (live?.dispatchId === dispatchId && !live.client.closed) {
      return { classification: "active", nativeSessionId: ref.nativeSessionId, receipt: null };
    }
    const journaled = this.journal.getDispatchByDispatchId(dispatchId) ?? this.journal.getDispatch(dispatchId);
    if (journaled && ["succeeded", "failed", "cancelled", "rejected"].includes(journaled.state) && journaled.receipt) {
      return {
        classification: "known_complete",
        nativeSessionId: ref.nativeSessionId,
        receipt: JSON.parse(journaled.receipt) as Record<string, unknown>,
      };
    }
    const mapped = this.journal.dispatchNative(dispatchId);
    if (!mapped) {
      return { classification: "never_started", nativeSessionId: ref.nativeSessionId, receipt: null };
    }
    return {
      classification: "uncertain",
      nativeSessionId: mapped,
      receipt: { dispatchId, nativeSessionId: mapped },
    };
  }

  async respondToInteraction(ref: NativeSessionRef, input: NativeInteractionResponse): Promise<InteractionReceipt> {
    const live = this.live.get(ref.appSessionId);
    if (!live) return { accepted: false, reason: "interaction_bridge_pending" };
    const result =
      input.outcome === "allow_once"
        ? { outcome: { outcome: "selected", optionId: "allow-once" } }
        : { outcome: { outcome: "cancelled" } };
    const answered = live.client.answerInteraction(input.nativeRequestId, result);
    return answered ? { accepted: true, reason: "answered" } : { accepted: false, reason: "stale_or_missing" };
  }

  async cancelTurn(ref: NativeSessionRef): Promise<CancelResult> {
    const live = this.live.get(ref.appSessionId);
    if (!live) return { status: "uncertain", evidence: "no_live_process" };
    live.cancelled = true;
    try {
      await live.client.cancel(ref.nativeSessionId);
      return { status: "cancelled", evidence: "session_cancel" };
    } catch {
      await live.client.close();
      return { status: "uncertain", evidence: "cancel_transport_lost" };
    }
  }

  async closeSession(ref: NativeSessionRef): Promise<void> {
    const live = this.live.get(ref.appSessionId);
    if (!live) return;
    await live.client.close();
    this.live.delete(ref.appSessionId);
  }

  diagnosticFor(appSessionId: string): string | null {
    const live = this.live.get(appSessionId);
    if (!live) return null;
    return boundDiagnostic(live.client.stderr);
  }

  interactionSeen(appSessionId: string): boolean {
    const live = this.live.get(appSessionId);
    if (!live) return false;
    return live.interaction || this.flags.get(live.client)?.interaction === true;
  }

  planContentFor(appSessionId: string): string | null {
    return this.live.get(appSessionId)?.planContent ?? null;
  }

  private readLocalAnswer(requestId: string): unknown {
    if (!this.answerDir) return undefined;
    const path = `${this.answerDir}/${requestId}.json`;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { outcome?: string };
      if (parsed.outcome === "allow_once") {
        return { outcome: { outcome: "selected", optionId: "allow-once" } };
      }
      if (parsed.outcome === "deny" || parsed.outcome === "cancel") {
        return { outcome: { outcome: "cancelled" } };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  private spawn(scope: ResolvedScope, model: string, mode: NativeMode): AcpClient {
    const command = resolveGrokExecutable(this.hostEnv);
    const env = sanitizeAgentEnv(this.hostEnv);
    const holder: { client?: AcpClient } = {};
    const client = new AcpClient({
      cwd: scope.cwd,
      command,
      args: grokAgentArgs({
        plan: mode === "plan",
        model,
        sandbox: scope.profileName,
        extra: permissionLaunchArgs(scope),
      }),
      env,
      onRequest: async (message): Promise<unknown> => {
        const kind = interactionKind(message.method);
        if (!kind) return undefined;
        const current = holder.client;
        if (!current) return undefined;
        const state = this.flags.get(current);
        if (state) state.interaction = true;
        const live = [...this.live.values()].find((item) => item.client === current);
        if (live) live.interaction = true;
        this.journal.rememberInteraction({
          nativeRequestId: String(message.id),
          kind,
          method: message.method,
        });
        live?.pendingEvents.push({
          type: "interaction_requested",
          kind,
          nativeRequestId: String(message.id),
        });
        if (kind === "plan_review" && live) {
          const content = typeof message.params?.planContent === "string" ? message.params.planContent : "";
          live.planContent = content.slice(0, 262144);
        }
        if (this.answerDir) {
          mkdirSync(this.answerDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(this.answerDir, "pending.json"), JSON.stringify({ nativeRequestId: String(message.id), kind }) + "\n", {
            mode: 0o600,
          });
        }
        if (this.waitForAnswers) {
          const answered = this.readLocalAnswer(String(message.id));
          if (answered !== undefined) {
            live?.pendingEvents.push({ type: "interaction_acknowledged", kind, outcome: interactionOutcome(answered) });
            return answered;
          }
          const pending = current.waitForInteraction(String(message.id), 15000);
          const started = Date.now();
          while (Date.now() - started < 15000) {
            const local = this.readLocalAnswer(String(message.id));
            if (local !== undefined) {
              current.answerInteraction(String(message.id), local);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const result = await pending;
          live?.pendingEvents.push({
            type: "interaction_acknowledged",
            kind,
            outcome: result === undefined ? "cancelled" : interactionOutcome(result),
          });
          return result;
        }
        live?.pendingEvents.push({ type: "interaction_acknowledged", kind, outcome: "cancelled" });
        return undefined;
      },
    });
    holder.client = client;
    this.flags.set(client, { cancelled: false, interaction: false });
    return client.start();
  }

  private async applyMode(client: AcpClient, sessionId: string, mode: NativeMode): Promise<void> {
    try {
      await client.setMode(sessionId, mode);
    } catch {
      // session/new already starts in the process permission mode
    }
  }

  private async ensureReady(): Promise<void> {
    const report = await this.probe("default");
    if (!report.available) {
      throw new Error(report.blockedReason ?? "adapter_unavailable");
    }
  }

  private ref(appSessionId: string, nativeSessionId: string): NativeSessionRef {
    return {
      appSessionId,
      nativeSessionId,
      adapterVersion: PINNED_GROK_VERSION,
      authIdentityRef: AUTH_IDENTITY_REF,
    };
  }
}

function readGrokVersion(command: string, hostEnv: NodeJS.ProcessEnv): string {
  return execFileSync(command, ["--version"], {
    encoding: "utf8",
    env: sanitizeAgentEnv(hostEnv),
    timeout: 10000,
  }).trim();
}

function interactionOutcome(result: unknown): "allowed" | "denied" | "cancelled" {
  const encoded = JSON.stringify(result ?? {});
  if (encoded.includes("allow")) return "allowed";
  if (encoded.includes("cancel")) return "cancelled";
  return "denied";
}

function blocked(reason: string, version: string): CapabilityReport {
  return {
    adapter: SIGNED_OFF_ADAPTER,
    version,
    available: false,
    authenticated: false,
    blockedReason: reason,
    models: [],
    modes: [],
  };
}
