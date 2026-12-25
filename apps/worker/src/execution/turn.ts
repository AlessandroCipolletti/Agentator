import { mkdirSync } from "node:fs";
import type { WorkerJournal } from "../journal/sqlite.js";
import { validateLocalSelection } from "../provider/catalogue.js";
import { GrokAcpAdapter } from "../provider/grok-adapter.js";
import { outcomeFromEvents } from "../provider/normalize.js";
import { parseScopeSnapshot, resolveSessionScope } from "../provider/scope-guard.js";
import {
  AUTH_IDENTITY_REF,
  SIGNED_OFF_ADAPTER,
  type NativeMode,
  type NativeSessionRef,
  type NormalizedAgentEvent,
} from "../provider/types.js";
import { resolveInsideRoot } from "../security/paths.js";
import { capturePlanArtifact, snapshotPlans, writeNativePlanContent, type PlanArtifactRef } from "../workspace/plans.js";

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
  if (sessionId === "" || text === "") {
    return fail(options, started, "invalid_turn", false);
  }
  let model: string;
  let mode: NativeMode;
  try {
    const choice = validateLocalSelection({
      model: options.payload.model,
      mode: options.payload.mode,
      speed: options.payload.speed,
      effort: options.payload.effort,
      catalogueRevision: options.payload.catalogueRevision,
    });
    model = choice.model;
    mode = choice.mode;
  } catch (error) {
    return fail(options, started, error instanceof Error ? error.message : "unsupported_capability", false);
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
    const planBefore = mode === "plan" ? snapshotPlans(options.workspaceRoot, scope.cwd) : null;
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
    let nativeFileRef: string | null = null;
    if (typeof options.payload.nativeFileRef === "string" && options.payload.nativeFileRef !== "") {
      try {
        nativeFileRef = `file://${resolveInsideRoot(options.workspaceRoot, options.payload.nativeFileRef)}`;
      } catch {
        return fail(options, started, "native_file_ref_invalid", false, native.nativeSessionId);
      }
    }
    for await (const event of adapter.sendTurn(native, {
      appSessionId: sessionId,
      dispatchId: options.commandId,
      prompt: text,
      model,
      mode,
      scope,
      credentialRef: AUTH_IDENTITY_REF,
      permissionPolicy: "deny-by-default",
      nativeFileRef,
    })) {
      events.push(event);
    }
    const outcome = outcomeFromEvents(events, {
      diagnostic: adapter.diagnosticFor(sessionId),
      nativeSessionId: native.nativeSessionId,
    });
    const unansweredPlanReview = mode === "plan" && Boolean(adapter.planContentFor(sessionId));
    if (
      adapter.interactionSeen(sessionId) &&
      outcome.status !== "succeeded" &&
      outcome.status !== "cancelled" &&
      !unansweredPlanReview
    ) {
      outcome.status = "uncertain";
      outcome.error = outcome.error ?? "interaction_unanswered";
    }
    if (unansweredPlanReview && outcome.status !== "cancelled") {
      outcome.status = "succeeded";
      outcome.error = null;
    }
    let artifact: PlanArtifactRef | null = null;
    if (mode === "plan" && planBefore) {
      const nativePlan = adapter.planContentFor(sessionId);
      if (nativePlan && nativePlan.trim() !== "") {
        writeNativePlanContent(scope.cwd, nativePlan, `native-${sessionId.slice(0, 8)}.plan.md`);
      }
      try {
        artifact = capturePlanArtifact({
          workspaceRoot: options.workspaceRoot,
          cwd: scope.cwd,
          before: planBefore,
          rootId: snapshot.kind === "global" ? "workspace" : snapshot.primaryRootId,
        });
      } catch (error) {
        if (outcome.status === "succeeded") {
          return finish(
            options,
            started,
            "failed",
            outcome.text,
            error instanceof Error ? error.message : "plan_artifact_missing",
            native.nativeSessionId,
            outcome.stopReason,
            outcome.usage,
            false,
            outcome.diagnostic,
            model,
            mode,
            null,
          );
        }
      }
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
      model,
      mode,
      artifact,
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
  model: string | null = null,
  mode: NativeMode | null = null,
  artifact: PlanArtifactRef | null = null,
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
      model,
      mode,
      artifact,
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
