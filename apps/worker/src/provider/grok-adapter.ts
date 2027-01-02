import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { authorizedCredentialRef, injectProfileCredential, resolveGrokExecutable, sanitizeAgentEnv } from "../security/env.js";
import type { WorkerJournal } from "../journal/sqlite.js";
import { AcpClient, grokAgentArgs, interactionKind } from "./acp-client.js";
import { boundInteractionSchema, interactionOutcome, nativeInteractionResult } from "./interaction.js";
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
  commandId: string;
  epoch: number;
  attempt: number;
  fencingGeneration: number;
  cancelled: boolean;
  interaction: boolean;
  pendingEvents: NormalizedAgentEvent[];
  planContent: string | null;
  planFileHint: string | null;
  pendingRequests: Map<string, { kind: string; method: string; schema: Record<string, unknown> }>;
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
    private readonly profileSecret: string | null = null,
    private readonly identityRef: string = AUTH_IDENTITY_REF,
  ) {}

  async probe(_profileId: string): Promise<CapabilityReport> {
    try {
      const command = resolveGrokExecutable(this.hostEnv);
      const version = readGrokVersion(command, this.hostEnv);
      if (!version.includes(PINNED_GROK_VERSION)) {
        return blocked("adapter_version", version);
      }
      if (!this.profileSecret && !existsSync(join(homedir(), ".grok", "auth.json"))) {
        return blocked("auth_failure", version);
      }
      authorizedCredentialRef(this.identityRef);
      return {
        adapter: SIGNED_OFF_ADAPTER,
        version,
        available: true,
        authenticated: true,
        blockedReason: null,
        models: ["grok-4.7", "grok-4.6", "composer-2.5"],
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
    const client = this.spawn(input.scope, input.model, input.mode, input.speed, input.effort);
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
        commandId: "",
        epoch: 0,
        attempt: 0,
        fencingGeneration: 0,
        cancelled: false,
        interaction: false,
        pendingEvents: [],
        planContent: null,
        planFileHint: null,
        pendingRequests: new Map(),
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
    speed = "standard",
    effort: string | null = null,
  ): Promise<NativeSessionRef> {
    authorizedCredentialRef(ref.authIdentityRef);
    await this.ensureReady();
    const stored = this.journal.nativeSession(ref.appSessionId);
    if (!stored || stored.nativeSessionId !== ref.nativeSessionId || stored.authIdentityRef !== this.identityRef) {
      throw new Error("native_session_unrestorable");
    }
    writeSandboxProfile(scope);
    const existing = this.live.get(ref.appSessionId);
    if (existing && existing.nativeSessionId === ref.nativeSessionId && !existing.client.closed) {
      return ref;
    }
    if (existing) await existing.client.close();
    const client = this.spawn(scope, model, mode, speed, effort);
    try {
      await client.initialize();
      await client.loadSession(ref.nativeSessionId, scope.cwd);
      await this.applyMode(client, ref.nativeSessionId, mode);
      this.live.set(ref.appSessionId, {
        client,
        nativeSessionId: ref.nativeSessionId,
        dispatchId: null,
        commandId: "",
        epoch: 0,
        attempt: 0,
        fencingGeneration: 0,
        cancelled: false,
        interaction: false,
        pendingEvents: [],
        planContent: null,
        planFileHint: null,
        pendingRequests: new Map(),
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
    live.commandId = input.commandId ?? input.dispatchId;
    live.epoch = input.epoch ?? 0;
    live.attempt = input.attempt ?? 0;
    live.fencingGeneration = input.fencingGeneration ?? 0;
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
      const promptPromise = live.client.prompt(ref.nativeSessionId, input.prompt, 86_400_000, input.nativeFileRef).finally(() => {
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
        interaction: live.pendingRequests.size > 0,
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
    if (journaled && ["succeeded", "failed", "cancelled", "rejected", "uncertain"].includes(journaled.state) && journaled.receipt) {
      return {
        classification: "known_complete",
        nativeSessionId: ref.nativeSessionId,
        receipt: JSON.parse(journaled.receipt) as Record<string, unknown>,
      };
    }
    const mapped = this.journal.dispatchNative(dispatchId);
    if (!journaled && !mapped) {
      return { classification: "never_started", nativeSessionId: ref.nativeSessionId, receipt: null };
    }
    if (journaled?.state === "intent" && !mapped) {
      return { classification: "never_started", nativeSessionId: ref.nativeSessionId, receipt: null };
    }
    if (journaled && ["started", "dispatched"].includes(journaled.state)) {
      return {
        classification: "interrupted",
        nativeSessionId: mapped ?? journaled.nativeId ?? ref.nativeSessionId,
        receipt: { dispatchId, startMarker: journaled.startMarker ?? null },
      };
    }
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
    const pending = live.pendingRequests.get(input.nativeRequestId);
    const result = input.result !== undefined
      ? input.result
      : input.outcome === "allow_once"
        ? { outcome: { outcome: "selected", optionId: "allow-once" } }
        : pending
          ? nativeInteractionResult(pending.kind, pending.method, pending.schema, {
              optionId: input.outcome === "deny" ? "reject-once" : "",
              decision: input.outcome === "deny" ? "deny" : "allow",
              outcome: input.outcome === "cancel" ? "abandoned" : undefined,
            })
          : { outcome: { outcome: "cancelled" } };
    const answered = live.client.answerInteraction(input.nativeRequestId, result);
    if (answered) {
      live.pendingRequests.delete(input.nativeRequestId);
      this.journal.markInteractionState(live.nativeSessionId, input.nativeRequestId, "acknowledged", "runtime_accepted", live.commandId || live.dispatchId || "");
    }
    return answered ? { accepted: true, reason: "answered" } : { accepted: false, reason: "stale_or_missing" };
  }

  async cancelTurn(ref: NativeSessionRef): Promise<CancelResult> {
    const live = this.live.get(ref.appSessionId);
    if (!live) return { status: "uncertain", evidence: "no_live_process" };
    live.cancelled = true;
    for (const [requestId, pending] of live.pendingRequests) {
      live.client.answerInteraction(requestId, failClosedNative(pending.kind));
      this.journal.markInteractionState(live.nativeSessionId, requestId, "cancelled", "", live.commandId || live.dispatchId || "");
    }
    live.pendingRequests.clear();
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

  planFileHintFor(appSessionId: string): string | null {
    return this.live.get(appSessionId)?.planFileHint ?? null;
  }

  private spawn(scope: ResolvedScope, model: string, mode: NativeMode, speed = "standard", effort: string | null = null): AcpClient {
    const command = resolveGrokExecutable(this.hostEnv);
    const env = injectProfileCredential(sanitizeAgentEnv(this.hostEnv), this.profileSecret);
    const holder: { client?: AcpClient } = {};
    const client = new AcpClient({
      cwd: scope.cwd,
      command,
      args: grokAgentArgs({
        plan: mode === "plan",
        model,
        speed,
        effort,
        sandbox: scope.profileName,
        extra: permissionLaunchArgs(scope),
      }),
      env,
      onRequest: async (message): Promise<unknown> => {
        const kind = interactionKind(message.method);
        if (!kind || kind === "elicitation") return undefined;
        const current = holder.client;
        if (!current) return undefined;
        const state = this.flags.get(current);
        if (state) state.interaction = true;
        const live = [...this.live.values()].find((item) => item.client === current);
        if (live) live.interaction = true;
        const schema = boundInteractionSchema(kind, message.params);
        const nativeRequestId = String(message.id);
        this.journal.rememberInteraction({
          nativeRequestId,
          kind,
          method: message.method,
          appSessionId: live ? [...this.live.entries()].find(([, item]) => item === live)?.[0] : "",
          nativeSessionId: live?.nativeSessionId ?? "",
          commandId: live?.commandId || live?.dispatchId || "",
          epoch: live?.epoch ?? 0,
          attempt: live?.attempt ?? 0,
          fencingGeneration: live?.fencingGeneration ?? 0,
          schema,
        });
        live?.pendingRequests.set(nativeRequestId, { kind, method: message.method, schema });
        if (kind === "plan_review" && live) {
          const params = message.params && typeof message.params === "object"
            ? message.params as Record<string, unknown>
            : {};
          const content = typeof params.planContent === "string" ? params.planContent : "";
          live.planContent = content.slice(0, 262144);
          const hint = typeof params.planName === "string" && params.planName.trim() !== ""
            ? params.planName
            : typeof params.name === "string" && params.name.trim() !== ""
              ? params.name
              : typeof params.title === "string" && params.title.trim() !== ""
                ? params.title
                : "";
          if (hint !== "") {
            live.planFileHint = hint.trim().slice(0, 191);
          }
        }
        if (live) {
          live.pendingEvents.push({
            type: "interaction_requested",
            kind,
            nativeRequestId,
            nativeSessionId: live.nativeSessionId,
            method: message.method,
            schema,
          });
        }
        const result = await current.waitForInteraction(nativeRequestId, 0);
        live?.pendingRequests.delete(nativeRequestId);
        if (result === undefined) {
          this.journal.markInteractionState(
            live?.nativeSessionId ?? "",
            nativeRequestId,
            live?.cancelled ? "cancelled" : "stale",
            live?.cancelled ? "cancelled" : "runtime_lost",
            live?.commandId || live?.dispatchId || "",
          );
          if (live && !live.cancelled) {
            live.pendingEvents.push({
              type: "interaction_stale",
              kind,
              nativeRequestId,
              nativeSessionId: live.nativeSessionId,
            });
          }
          return failClosedNative(kind);
        }
        if (live) {
          live.pendingEvents.push({
            type: "interaction_acknowledged",
            kind,
            nativeRequestId,
            nativeSessionId: live.nativeSessionId,
            outcome: interactionOutcome(result),
          });
        }
        this.journal.markInteractionState(live?.nativeSessionId ?? "", nativeRequestId, "acknowledged", "runtime_accepted", live?.commandId || live?.dispatchId || "");
        return result;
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
      authIdentityRef: this.identityRef,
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

function failClosedNative(kind: string): unknown {
  if (kind === "plan_review") return { outcome: "abandoned" };
  if (kind === "question") return { outcome: "cancelled" };
  return { outcome: { outcome: "cancelled" } };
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
