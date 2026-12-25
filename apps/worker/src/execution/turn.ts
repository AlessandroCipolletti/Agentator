import { mkdirSync } from "node:fs";
import type { WorkerJournal } from "../journal/sqlite.js";
import { GrokAcpAdapter } from "../provider/grok-adapter.js";
import { outcomeFromEvents } from "../provider/normalize.js";
import { parseScopeSnapshot, resolveSessionScope } from "../provider/scope-guard.js";
import {
  AUTH_IDENTITY_REF,
  DEFAULT_MODEL,
  SIGNED_OFF_ADAPTER,
  type NativeMode,
  type NativeSessionRef,
  type NormalizedAgentEvent,
} from "../provider/types.js";

export type ProductionTurnResult = {
  status: "succeeded" | "failed" | "cancelled" | "uncertain";
  result: Record<string, unknown>;
  receipt: Record<string, unknown>;
};

export async function runProductionTurn(options: {
  commandId: string;
  turnId: string;
  payload: Record<string, unknown>;
  workspaceRoot: string;
  agentDataDir: string;
  journal: WorkerJournal;
  cancelled: () => boolean;
  renew?: () => Promise<void>;
}): Promise<ProductionTurnResult> {
  const started = Date.now();
  const sessionId = typeof options.payload.sessionId === "string" ? options.payload.sessionId : "";
  const text = typeof options.payload.text === "string" ? options.payload.text : "";
  const model = typeof options.payload.model === "string" && options.payload.model !== "" ? options.payload.model : DEFAULT_MODEL;
  const mode: NativeMode = options.payload.mode === "plan" ? "plan" : "agent";
  if (sessionId === "" || text === "") {
    return fail(options, started, "invalid_turn", false);
  }
  if (model === "fixture" || model !== DEFAULT_MODEL) {
    return fail(options, started, "unsupported_capability", false);
  }

  const answerDir = `${options.agentDataDir}/answers`;
  mkdirSync(answerDir, { recursive: true, mode: 0o700 });
  const adapter = new GrokAcpAdapter(options.journal, process.env, true, answerDir);
  let native: NativeSessionRef | null = null;
  const renewTimer = options.renew
    ? setInterval(() => {
        void options.renew?.();
      }, 10000)
    : null;
  const cancelTimer = setInterval(() => {
    if (options.cancelled() && native) {
      void adapter.cancelTurn(native);
    }
  }, 400);

  try {
    const snapshot = parseScopeSnapshot(options.payload.scope);
    const scope = resolveSessionScope(options.workspaceRoot, options.journal, snapshot, options.agentDataDir);
    const probe = await adapter.probe("default");
    if (!probe.available) {
      return fail(options, started, probe.blockedReason ?? "adapter_unavailable", false);
    }
    const stored = options.journal.nativeSession(sessionId);
    if (stored) {
      native = await adapter.resumeSession(
        {
          appSessionId: sessionId,
          nativeSessionId: stored.nativeSessionId,
          adapterVersion: stored.adapterVersion,
          authIdentityRef: stored.authIdentityRef,
        },
        scope,
        mode,
        model,
      );
    } else {
      native = await adapter.createSession({
        appSessionId: sessionId,
        scope,
        model,
        mode,
        credentialRef: AUTH_IDENTITY_REF,
      });
    }
    if (options.cancelled()) {
      await adapter.cancelTurn(native);
      return finish(options, started, "cancelled", null, "cancelled", native.nativeSessionId, null, null, false);
    }
    const events: NormalizedAgentEvent[] = [];
    for await (const event of adapter.sendTurn(native, {
      appSessionId: sessionId,
      dispatchId: options.commandId,
      prompt: text,
      model,
      mode,
      scope,
      credentialRef: AUTH_IDENTITY_REF,
      permissionPolicy: "deny-by-default",
    })) {
      events.push(event);
    }
    const outcome = outcomeFromEvents(events, {
      diagnostic: adapter.diagnosticFor(sessionId),
      nativeSessionId: native.nativeSessionId,
    });
    if (adapter.interactionSeen(sessionId) && outcome.status !== "succeeded" && outcome.status !== "cancelled") {
      outcome.status = "uncertain";
      outcome.error = outcome.error ?? "interaction_unanswered";
    }
    return finish(
      options,
      started,
      outcome.status,
      outcome.text,
      outcome.error,
      native.nativeSessionId,
      outcome.stopReason,
      outcome.usage,
      outcome.retryable,
      outcome.diagnostic,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "adapter_failed";
    const retryable = message === "adapter_unavailable" || message === "ACP timeout waiting for initialize";
    if (message === "native_session_unrestorable") {
      return fail(options, started, message, false, native?.nativeSessionId ?? null);
    }
    return fail(options, started, message, retryable, native?.nativeSessionId ?? null);
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    clearInterval(cancelTimer);
    if (native) {
      await adapter.closeSession(native);
    }
  }
}

function fail(
  options: { commandId: string; turnId: string },
  started: number,
  error: string,
  retryable: boolean,
  nativeSessionId: string | null = null,
): ProductionTurnResult {
  return finish(options, started, "failed", null, error, nativeSessionId, null, null, retryable);
}

function finish(
  options: { commandId: string; turnId: string },
  started: number,
  status: ProductionTurnResult["status"],
  text: string | null,
  error: string | null,
  nativeSessionId: string | null,
  stopReason: string | null,
  usage: unknown,
  retryable: boolean,
  diagnostic: string | null = null,
): ProductionTurnResult {
  const durationMs = Date.now() - started;
  return {
    status,
    result: {
      text,
      error,
      usage: usage ?? null,
      durationMs,
      terminal: status,
      retryable,
      adapter: SIGNED_OFF_ADAPTER,
      nativeSessionRef: nativeSessionId,
      nativeId: nativeSessionId,
      stopReason,
    },
    receipt: {
      commandId: options.commandId,
      turnId: options.turnId,
      adapter: SIGNED_OFF_ADAPTER,
      executed: status !== "failed" || nativeSessionId !== null,
      status,
      nativeSessionId,
      diagnostic: diagnostic ? diagnostic.slice(0, 400) : null,
    },
  };
}
