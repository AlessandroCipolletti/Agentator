import type { WorkerJournal } from "../journal/sqlite.js";
import { childCannotChangeProfile, resolveDispatchProfile } from "../credentials/policy.js";
import { validateLocalSelection } from "../provider/catalogue.js";
import { GrokAcpAdapter } from "../provider/grok-adapter.js";
import { nativeInteractionResult, validateWorkerAnswer } from "../provider/interaction.js";
import { outcomeFromEvents } from "../provider/normalize.js";
import { parseScopeSnapshot, resolveSessionScope } from "../provider/scope-guard.js";
import {
  AUTH_IDENTITY_REF,
  SIGNED_OFF_ADAPTER,
  type NativeMode,
  type NativeSessionRef,
  type NormalizedAgentEvent,
} from "../provider/types.js";
import { applyGitPermissionDecision, beginGitGuard, finishGitGuard, type GitGuard } from "../git/index.js";
import { resolveInsideRoot } from "../security/paths.js";
import { attachmentPolicyFromPayload, attachmentRefsFromPayload, rootsFromPayload, validateAttachmentRefs } from "./attachments.js";
import {
  capturePlanArtifact,
  ensureProjectPlansDirectory,
  preparePlanPreview,
  resolveImplicitPlanFileRef,
  resolvePlanFileName,
  resolvePlanFolder,
  snapshotPlans,
  stagePlanArtifactForGit,
  writeNativePlanContent,
  type PlanArtifactRef,
} from "../workspace/plans.js";
import { classifyFailure } from "../retry/classify.js";

export type ProductionTurnResult = {
  status: "succeeded" | "failed" | "cancelled" | "uncertain";
  result: Record<string, unknown>;
  receipt: Record<string, unknown>;
};

export type InteractionBridge = {
  epoch: number;
  attempt: number;
  fencingGeneration: number;
  commandId: string;
  postEvent: (event: Record<string, unknown>) => Promise<void>;
  postArtifact?: (artifact: Record<string, unknown>) => Promise<void>;
  takeAnswer: (nativeSessionId: string, nativeRequestId: string) => Record<string, unknown> | undefined;
  markWaiting: (waiting: boolean) => void;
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
  bridge?: InteractionBridge;
  downloadAttachment?: (id: string) => Promise<{ bytes: Buffer; hash: string; size: number }>;
}): Promise<ProductionTurnResult> {
  const started = Date.now();
  const sessionId = typeof options.payload.sessionId === "string" ? options.payload.sessionId : "";
  const text = typeof options.payload.text === "string" ? options.payload.text : "";
  if (sessionId === "" || text === "") {
    return fail(options, started, "invalid_turn", false);
  }
  let model: string;
  let mode: NativeMode;
  let speed = "standard";
  let effort: string | null = null;
  let identityRef = AUTH_IDENTITY_REF;
  let profileSecret: string | null = null;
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
    speed = choice.speed;
    effort = choice.effort;
    const stats = options.journal.sessionDispatchStats(sessionId);
    const budget = options.journal.loadBudget();
    const sessionAlias = typeof options.payload.sessionProfileAlias === "string" && options.payload.sessionProfileAlias !== ""
      ? options.payload.sessionProfileAlias
      : (typeof options.payload.profileAlias === "string" && options.payload.profileAlias !== "" ? options.payload.profileAlias : "cached-login");
    childCannotChangeProfile(sessionAlias, options.payload.profileAlias);
    const decision = resolveDispatchProfile({
      agentDataDir: options.agentDataDir,
      alias: options.payload.profileAlias,
      model: options.payload.model,
      mode: options.payload.mode,
      speed: options.payload.speed,
      effort: options.payload.effort,
      catalogueRevision: options.payload.catalogueRevision,
      budget,
      billedClass: budget?.billedClass ?? "unknown",
      sessionTurnCount: Math.max(0, stats.turnCount - 1),
      sessionAgeSeconds: stats.ageSeconds,
    });
    identityRef = decision.identityRef;
    profileSecret = decision.secret;
  } catch (error) {
    return fail(options, started, error instanceof Error ? error.message : "unsupported_capability", false);
  }

  const adapter = new GrokAcpAdapter(options.journal, process.env, profileSecret, identityRef);
  let native: NativeSessionRef | null = null;
  let gitGuard: GitGuard | null = null;
  const settleGit = (): Record<string, unknown> | null => {
    if (!gitGuard) return null;
    const finished = finishGitGuard({
      journal: options.journal,
      guard: gitGuard,
      sessionId,
      commandId: options.commandId,
      turnId: options.turnId,
      expectCommit: gitAuth.commit,
      expectPush: gitAuth.push,
      approvedRemote: gitAuth.remote,
      approvedBranch: gitAuth.branch,
    });
    gitGuard = null;
    return finished.compact;
  };
  const gitAuth = {
    commit: payloadExpects(options.payload, "commit"),
    push: payloadExpects(options.payload, "push"),
    remote: typeof options.payload.approvedRemote === "string" ? options.payload.approvedRemote : null,
    branch: typeof options.payload.approvedBranch === "string" ? options.payload.approvedBranch : null,
  };
  let lockWaitPosted = false;
  const renewTimer = options.renew
    ? setInterval(() => {
        void options.renew?.().catch((error: unknown) => {
          console.error(`lease renew failed: ${error instanceof Error ? error.message : "unknown"}`);
        });
      }, 10000)
    : null;
  const cancelTimer = setInterval(() => {
    if (options.cancelled() && native) {
      void adapter.cancelTurn(native);
    }
  }, 400);
  const delivered = new Set<string>();
  const pendingNative = new Set<string>();

  try {
    const snapshot = parseScopeSnapshot(options.payload.scope);
    const scope = resolveSessionScope(options.workspaceRoot, options.journal, snapshot, options.agentDataDir);
    try {
      gitGuard = await beginGitGuard({
        journal: options.journal,
        scope,
        workspaceRoot: options.workspaceRoot,
        sessionId,
        commandId: options.commandId,
        turnId: options.turnId,
        epoch: options.bridge?.epoch ?? 0,
        cancelled: options.cancelled,
        markWaiting: (waiting) => {
          options.bridge?.markWaiting(waiting);
          if (!options.bridge || lockWaitPosted === waiting) return;
          lockWaitPosted = waiting;
          void options.bridge.postEvent({
            eventId: `${options.commandId}:lock:${waiting ? "wait" : "ready"}`,
            commandId: options.commandId,
            fencingGeneration: options.bridge.fencingGeneration,
            attempt: options.bridge.attempt,
            status: waiting ? "repository_lock_wait" : "repository_lock_ready",
          });
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "git_guard_failed";
      if (message === "cancelled") {
        return finish(options, started, "cancelled", null, "cancelled", null, null, null, false);
      }
      return fail(options, started, message, false, null, {
        pause: true,
        error: message,
        repos: [],
      });
    }
    const planFolder = mode === "plan" ? resolvePlanFolder(options.payload) : null;
    if (mode === "plan" && planFolder !== null) {
      ensureProjectPlansDirectory(scope.cwd, planFolder);
    }
    const planBefore = mode === "plan" ? snapshotPlans(options.workspaceRoot, scope.cwd) : null;
    const probe = await adapter.probe("default");
    if (!probe.available) {
      return fail(options, started, probe.blockedReason ?? "adapter_unavailable", false, null, settleGit());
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
        speed,
        effort,
      );
    } else {
      native = await adapter.createSession({
        appSessionId: sessionId,
        scope,
        model,
        mode,
        speed,
        effort,
        credentialRef: identityRef,
      });
    }
    if (options.cancelled()) {
      await adapter.cancelTurn(native);
      const gitSummary = settleGit();
      if (gitSummary && gitSummary.pause === true) {
        return fail(
          options,
          started,
          typeof gitSummary.error === "string" ? gitSummary.error : "missing_receipt",
          false,
          native.nativeSessionId,
          gitSummary,
        );
      }
      return finish(options, started, "cancelled", null, "cancelled", native.nativeSessionId, null, null, false, null, null, null, null, gitSummary);
    }
    const events: NormalizedAgentEvent[] = [];
    let nativeFileRef: string | null = null;
    try {
      const uploadId = typeof options.payload.uploadAttachmentId === "string" ? options.payload.uploadAttachmentId : "";
      if (uploadId !== "") {
        if (!options.downloadAttachment) {
          return fail(options, started, "attachment_unsupported", false, native.nativeSessionId, settleGit());
        }
        const downloaded = await options.downloadAttachment(uploadId);
        const expectedHash = Array.isArray(options.payload.attachments) && options.payload.attachments[0] && typeof options.payload.attachments[0] === "object"
          ? String((options.payload.attachments[0] as Record<string, unknown>).contentHash ?? downloaded.hash)
          : downloaded.hash;
        const expectedSize = Array.isArray(options.payload.attachments) && options.payload.attachments[0] && typeof options.payload.attachments[0] === "object"
          ? Number((options.payload.attachments[0] as Record<string, unknown>).size ?? downloaded.size)
          : downloaded.size;
        const { stageBytes } = await import("../workspace/staging.js");
        const staged = stageBytes({
          agentDataDir: options.agentDataDir,
          id: uploadId,
          bytes: downloaded.bytes,
          expectedHash,
          expectedSize,
        });
        options.journal.recordAttachmentReceipt({
          id: `${options.commandId}:download`,
          kind: "download",
          attachmentId: uploadId,
          hash: staged.hash,
          size: staged.size,
          stagingPath: staged.path,
          status: "staged",
        });
        nativeFileRef = `file://${staged.path}`;
      } else {
        const refs = attachmentRefsFromPayload(options.payload);
        const validated = validateAttachmentRefs(
          options.workspaceRoot,
          refs,
          rootsFromPayload(options.payload),
          attachmentPolicyFromPayload(options.payload),
        );
        const payloadPlanRef = typeof options.payload.nativeFileRef === "string" && options.payload.nativeFileRef !== ""
          ? options.payload.nativeFileRef
          : null;
        let planPath: string | null = null;
        if (refs.length > 0) {
          if (typeof validated === "string" && validated !== "") {
            planPath = validated;
          }
        } else {
          planPath = resolveImplicitPlanFileRef({
            workspaceRoot: options.workspaceRoot,
            cwd: scope.cwd,
            planFolder: resolvePlanFolder(options.payload),
            mode,
            promptText: text,
            sessionPlanRef: payloadPlanRef,
          });
        }
        if (typeof planPath === "string" && planPath !== "") {
          nativeFileRef = `file://${resolveInsideRoot(options.workspaceRoot, planPath)}`;
        }
        if (refs.length > 0 && nativeFileRef === null) {
          return fail(options, started, "attachment_unsupported", false, native.nativeSessionId, settleGit());
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "attachment_unresolved";
      return fail(options, started, message, false, native.nativeSessionId, settleGit());
    }
    for await (const event of adapter.sendTurn(native, {
      appSessionId: sessionId,
      dispatchId: options.commandId,
      prompt: text,
      model,
      mode,
      scope,
      credentialRef: identityRef,
      permissionPolicy: "deny-by-default",
      nativeFileRef,
      commandId: options.commandId,
      epoch: options.bridge?.epoch,
      attempt: options.bridge?.attempt,
      fencingGeneration: options.bridge?.fencingGeneration,
    })) {
      events.push(event);
      if (event.type === "interaction_requested" && options.bridge && event.nativeRequestId) {
        pendingNative.add(event.nativeRequestId);
        options.bridge.markWaiting(true);
        let schema = event.schema ?? {};
        if (event.kind === "plan_review") {
          schema = enrichPlanReviewSchema({
            schema,
            workspaceRoot: options.workspaceRoot,
            cwd: scope.cwd,
            rootId: snapshot.kind === "global" ? "workspace" : snapshot.primaryRootId,
            sessionId,
            nativePlanContent: adapter.planContentFor(sessionId),
            planFileHint: adapter.planFileHintFor(sessionId),
            planFolder: resolvePlanFolder(options.payload),
          });
        }
        await options.bridge.postEvent({
          eventId: `${options.commandId}:interaction:${event.nativeRequestId}`,
          commandId: options.commandId,
          fencingGeneration: options.bridge.fencingGeneration,
          attempt: options.bridge.attempt,
          status: "interaction_requested",
          kind: event.kind,
          nativeRequestId: event.nativeRequestId,
          nativeSessionId: event.nativeSessionId ?? native.nativeSessionId,
          method: event.method,
          schema,
        });
        if (event.kind === "plan_review" && options.bridge.postArtifact && schema.artifact && typeof schema.artifact === "object") {
          const artifact = schema.artifact as Record<string, unknown>;
          await options.bridge.postArtifact({
            commandId: options.commandId,
            fencingGeneration: options.bridge.fencingGeneration,
            attempt: options.bridge.attempt,
            epoch: options.bridge.epoch,
            nativeRequestId: event.nativeRequestId,
            nativeSessionId: event.nativeSessionId ?? native.nativeSessionId,
            rootId: artifact.rootId,
            relativePath: artifact.relativePath,
            contentHash: artifact.contentHash,
            size: artifact.size,
            preview: typeof schema.preview === "string" ? schema.preview : schema.planContent,
            previewTruncated: schema.previewTruncated === true,
          });
        }
      }
      if (event.type === "interaction_requested" && event.nativeRequestId && native) {
        void deliverWhenAnswered({
          adapter,
          native,
          nativeRequestId: event.nativeRequestId,
          kind: event.kind ?? "",
          method: event.method ?? "",
          schema: event.schema ?? {},
          bridge: options.bridge,
          delivered,
          cancelled: options.cancelled,
          gitAuth,
        });
      }
      if (event.type === "interaction_acknowledged") {
        if (event.nativeRequestId) pendingNative.delete(event.nativeRequestId);
        options.bridge?.markWaiting(pendingNative.size > 0);
        if (options.bridge && event.nativeRequestId) {
          await options.bridge.postEvent({
            eventId: `${options.commandId}:ack:${event.nativeRequestId}`,
            commandId: options.commandId,
            fencingGeneration: options.bridge.fencingGeneration,
            attempt: options.bridge.attempt,
            status: "interaction_acknowledged",
            kind: event.kind,
            nativeRequestId: event.nativeRequestId,
            nativeSessionId: event.nativeSessionId ?? native.nativeSessionId,
          });
        }
      }
      if (event.type === "interaction_stale") {
        if (event.nativeRequestId) pendingNative.delete(event.nativeRequestId);
        options.bridge?.markWaiting(pendingNative.size > 0);
        if (options.bridge && event.nativeRequestId) {
          await options.bridge.postEvent({
            eventId: `${options.commandId}:stale:${event.nativeRequestId}`,
            commandId: options.commandId,
            fencingGeneration: options.bridge.fencingGeneration,
            attempt: options.bridge.attempt,
            status: "interaction_stale",
            kind: event.kind,
            nativeRequestId: event.nativeRequestId,
            nativeSessionId: event.nativeSessionId ?? native.nativeSessionId,
          });
        }
      }
    }
    const outcome = outcomeFromEvents(events, {
      diagnostic: adapter.diagnosticFor(sessionId),
      nativeSessionId: native.nativeSessionId,
    });
    if (adapter.interactionSeen(sessionId) && outcome.status !== "succeeded" && outcome.status !== "cancelled") {
      outcome.status = "uncertain";
      outcome.error = outcome.error ?? "interaction_unanswered";
    }
    let artifact: PlanArtifactRef | null = null;
    if (mode === "plan" && planBefore) {
      const activePlanFolder = planFolder ?? resolvePlanFolder(options.payload);
      const planFileName = resolvePlanFileName({
        planName: adapter.planFileHintFor(sessionId),
        sessionId,
      });
      const nativePlan = adapter.planContentFor(sessionId);
      if (nativePlan && nativePlan.trim() !== "") {
        const stored = writeNativePlanContent(scope.cwd, nativePlan, planFileName, activePlanFolder);
        stagePlanArtifactForGit({ workspaceRoot: options.workspaceRoot, storedPath: stored });
      }
      try {
        artifact = capturePlanArtifact({
          workspaceRoot: options.workspaceRoot,
          cwd: scope.cwd,
          before: planBefore,
          rootId: snapshot.kind === "global" ? "workspace" : snapshot.primaryRootId,
          planFolder: activePlanFolder,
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
            settleGit(),
          );
        }
      }
    }
    const gitSummary = settleGit();
    if (gitSummary && gitSummary.pause === true) {
      return finish(
        options,
        started,
        "failed",
        outcome.text,
        typeof gitSummary.error === "string" ? gitSummary.error : "missing_receipt",
        native.nativeSessionId,
        outcome.stopReason,
        outcome.usage,
        false,
        outcome.diagnostic,
        model,
        mode,
        artifact,
        gitSummary,
      );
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
      gitSummary,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "adapter_failed";
    const retryable = message === "adapter_unavailable" || message === "ACP timeout waiting for initialize";
    const gitSummary = settleGit();
    if (message === "native_session_unrestorable") {
      return fail(options, started, message, false, native?.nativeSessionId ?? null, gitSummary);
    }
    return fail(options, started, message, retryable, native?.nativeSessionId ?? null, gitSummary);
  } finally {
    options.bridge?.markWaiting(false);
    if (gitGuard) settleGit();
    if (renewTimer) clearInterval(renewTimer);
    clearInterval(cancelTimer);
    if (native) {
      await adapter.closeSession(native);
    }
  }
}

function payloadExpects(payload: Record<string, unknown>, key: "commit" | "push"): boolean {
  const expectation = payload.gitExpectation;
  if (!expectation || typeof expectation !== "object") return false;
  return (expectation as Record<string, unknown>)[key] === true;
}

function enrichPlanReviewSchema(options: {
  schema: Record<string, unknown>;
  workspaceRoot: string;
  cwd: string;
  rootId: string;
  sessionId: string;
  nativePlanContent?: string | null;
  planFileHint?: string | null;
  planFolder?: string;
}): Record<string, unknown> {
  const nativePlan = typeof options.nativePlanContent === "string" ? options.nativePlanContent : "";
  const schemaPlan = typeof options.schema.planContent === "string" ? options.schema.planContent : "";
  const planContent = nativePlan.trim() !== "" ? nativePlan : schemaPlan;
  if (planContent.trim() === "") {
    return options.schema;
  }
  const schemaPlanName = typeof options.schema.planName === "string" ? options.schema.planName : null;
  const schemaTitle = typeof options.schema.title === "string" ? options.schema.title : null;
  const planFileName = resolvePlanFileName({
    planName: options.planFileHint ?? schemaPlanName,
    title: schemaTitle,
    sessionId: options.sessionId,
  });
  try {
    const prepared = preparePlanPreview({
      workspaceRoot: options.workspaceRoot,
      cwd: options.cwd,
      rootId: options.rootId,
      planContent,
      planName: planFileName,
      planFolder: options.planFolder,
    });
    stagePlanArtifactForGit({
      workspaceRoot: options.workspaceRoot,
      storedPath: resolveInsideRoot(options.workspaceRoot, prepared.artifact.relativePath),
    });
    return {
      ...options.schema,
      planContent: prepared.preview,
      preview: prepared.preview,
      previewTruncated: prepared.previewTruncated,
      artifact: prepared.artifact,
    };
  } catch {
    return options.schema;
  }
}

async function deliverWhenAnswered(options: {
  adapter: GrokAcpAdapter;
  native: NativeSessionRef;
  nativeRequestId: string;
  kind: string;
  method: string;
  schema: Record<string, unknown>;
  bridge?: InteractionBridge;
  delivered: Set<string>;
  cancelled: () => boolean;
  gitAuth?: { commit: boolean; push: boolean; remote: string | null; branch: string | null };
}): Promise<void> {
  if (!options.bridge) return;
  while (!options.cancelled()) {
    const answer = options.bridge.takeAnswer(options.native.nativeSessionId, options.nativeRequestId);
    if (answer) {
      if (options.delivered.has(options.nativeRequestId)) return;
      const answerKind = typeof answer.kind === "string" ? answer.kind : options.kind;
      if (answerKind !== "" && answerKind !== options.kind) {
        await options.bridge.postEvent({
          eventId: `${options.bridge.commandId}:stale:${options.nativeRequestId}`,
          commandId: options.bridge.commandId,
          fencingGeneration: options.bridge.fencingGeneration,
          attempt: options.bridge.attempt,
          status: "interaction_stale",
          kind: options.kind,
          nativeRequestId: options.nativeRequestId,
          nativeSessionId: options.native.nativeSessionId,
        });
        return;
      }
      try {
        validateWorkerAnswer(options.kind, options.schema, answer);
        if (options.gitAuth) {
          applyGitPermissionDecision(options.gitAuth, options.kind, options.schema, answer);
        }
        const result = nativeInteractionResult(options.kind, options.method, options.schema, answer);
        const receipt = await options.adapter.respondToInteraction(options.native, {
          nativeRequestId: options.nativeRequestId,
          result,
        });
        if (receipt.accepted) {
          options.delivered.add(options.nativeRequestId);
          return;
        }
        await options.bridge.postEvent({
          eventId: `${options.bridge.commandId}:stale:${options.nativeRequestId}`,
          commandId: options.bridge.commandId,
          fencingGeneration: options.bridge.fencingGeneration,
          attempt: options.bridge.attempt,
          status: "interaction_stale",
          kind: options.kind,
          nativeRequestId: options.nativeRequestId,
          nativeSessionId: options.native.nativeSessionId,
        });
        return;
      } catch {
        // invalid answers stay pending; PHP already rejected them
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function fail(
  options: { commandId: string; turnId: string },
  started: number,
  error: string,
  retryable: boolean,
  nativeSessionId: string | null = null,
  gitSummary: Record<string, unknown> | null = null,
): ProductionTurnResult {
  return finish(options, started, "failed", null, error, nativeSessionId, null, null, retryable, null, null, null, null, gitSummary);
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
  gitSummary: Record<string, unknown> | null = null,
): ProductionTurnResult {
  const durationMs = Date.now() - started;
  const classified = error ? classifyFailure({ message: error }) : null;
  return {
    status,
    result: {
      text,
      error,
      usage: usage ?? null,
      durationMs,
      terminal: status,
      retryable: classified?.class === "quota_exhausted" || classified?.class === "auth_failure" ? false : retryable,
      adapter: SIGNED_OFF_ADAPTER,
      nativeSessionRef: nativeSessionId,
      nativeId: nativeSessionId,
      stopReason,
      model,
      mode,
      artifact,
      gitSummary,
      failureClass: classified?.class ?? null,
      quotaResetAt: classified?.class === "quota_exhausted" ? classified.quotaResetAt : null,
    },
    receipt: {
      commandId: options.commandId,
      turnId: options.turnId,
      adapter: SIGNED_OFF_ADAPTER,
      executed: status !== "failed" || nativeSessionId !== null,
      status,
      nativeSessionId,
      diagnostic: diagnostic ? diagnostic.slice(0, 400) : null,
      gitSummary,
    },
  };
}
