import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { loadWorkerConfig, loadWorkerEnv } from "./config/index.js";
import { ControlPlaneClient } from "./control-plane/client.js";
import { nextPollDelayMs } from "./control-plane/poll.js";
import { executeFixtureCommand } from "./execution/fixture.js";
import { applyFixtureCommit } from "./execution/fixture-git.js";
import { attachmentPolicyFromPayload, attachmentRefsFromPayload, currentAttachmentMeta, rootsFromPayload, validateAttachmentRefs } from "./execution/attachments.js";
import { runProductionTurn } from "./execution/turn.js";
import { childCannotChangeProfile, commandDispatchAlias, resolveDispatchProfile } from "./credentials/policy.js";
import { applyRemotePolicy, loadProfiles, markProfileHealth } from "./credentials/store.js";
import { publishPayload } from "./credentials/status.js";
import { pinnedCatalogue, validateLocalSelection } from "./provider/catalogue.js";
import { runFixtureTurn } from "./provider/fixture.js";
import { classifyFailure } from "./retry/classify.js";
import { SIGNED_OFF_ADAPTER } from "./provider/types.js";
import { scanWorkspace } from "./workspace/inventory.js";
import { executeWorkspaceCommand } from "./workspace/mutate.js";
import { discoverFiles, verifyExpectedArtifact } from "./workspace/discover.js";
import { placePlanInDirectory, previewWorkspaceFile, resolvePlanFolder } from "./workspace/plans.js";
import { listAttachableFiles } from "./workspace/list-files.js";
import { cleanupStaleStaging, stageBytes } from "./workspace/staging.js";
import { workerLog } from "./log.js";
import { describeSpeech, transcribeLocal } from "./speech/index.js";
import { abortGitGuard, beginGitGuard, commandHasUnackedLocalEdits, finishGitGuard, reconcileLostReceipts, reconcileOrphanLocks, type GitGuard } from "./git/index.js";
import { parseScopeSnapshot, resolveSessionScope } from "./provider/scope-guard.js";
import { remoteSha } from "./git/baseline.js";
import { acquireProcessLock } from "./journal/lock.js";
import { classifyDispatch, CrashWindowError, maybeCrash, requestedCrashWindow, shouldResend, type DispatchClass } from "./journal/recovery.js";
import { WorkerJournal } from "./journal/sqlite.js";
import { GrokAcpAdapter } from "./provider/grok-adapter.js";
import { assertOwnedDirectory, assertPrivateDataDir } from "./security/paths.js";
import { resolveWorkerSecret } from "./security/index.js";

type ClaimedCommand = {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  fencingGeneration: number;
  attempt: number;
};

export async function startWorker(env: NodeJS.ProcessEnv = loadWorkerEnv()): Promise<void> {
  const config = loadWorkerConfig(env);
  const secretRef = env.WORKER_SECRET_REF;
  if (!secretRef) {
    throw new Error("WORKER_SECRET_REF is required");
  }
  const workspaceRoot = assertOwnedDirectory(config.workspaceRoot);
  mkdirSync(config.agentDataDir, { recursive: true, mode: 0o700 });
  chmodSync(config.agentDataDir, 0o700);
  assertPrivateDataDir(config.agentDataDir, workspaceRoot);
  const releaseLock = acquireProcessLock(config.agentDataDir);
  const journal = new WorkerJournal(config.agentDataDir);
  const secret = resolveWorkerSecret(secretRef);
  const client = new ControlPlaneClient({
    baseUrl: config.controlPlaneUrl,
    workerId: config.workerId,
    secret,
    version: "0.0.0",
  });

  let stopping = false;
  let epoch = 1;
  let failures = 0;
  let controlCursor = 0;
  let suggestedPollMs = config.pollIntervalMs || 2500;
  const cancelledTurns = new Set<string>();
  const acceptedAnswers = new Map<string, Record<string, unknown>>();
  const inFlight = new Map<string, { waiting: boolean; done: Promise<void> }>();

  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const applyHeartbeat = (heartbeat: Record<string, unknown>) => {
    if (typeof heartbeat.epoch === "number" && heartbeat.epoch !== epoch) {
      epoch = heartbeat.epoch;
      journal.setInstallation(config.workerId, epoch, "epoch");
    }
    if (typeof heartbeat.nextPollIntervalMs === "number") {
      suggestedPollMs = heartbeat.nextPollIntervalMs;
    }
    if (heartbeat.budget) {
      journal.rememberBudget(heartbeat.budget);
    }
    if (heartbeat.credentialPolicy) {
      applyRemotePolicy(config.agentDataDir, heartbeat.credentialPolicy);
    }
  };

  const applyCredentialRequests = async (heartbeat: Record<string, unknown>) => {
    const pending = Array.isArray(heartbeat.pendingCredentialRequests) ? heartbeat.pendingCredentialRequests : [];
    const ids: string[] = [];
    for (const item of pending) {
      if (!item || typeof item !== "object") continue;
      const request = item as Record<string, unknown>;
      const alias = typeof request.alias === "string" ? request.alias : "";
      const action = typeof request.action === "string" ? request.action : "";
      if (alias === "" || !["add", "replace", "remove"].includes(action)) continue;
      console.log(`credential manage request: ${action} ${alias}. Complete it locally with pnpm credentials:${action === "add" ? "add" : action}.`);
      if (typeof request.id === "string") ids.push(request.id);
    }
    if (ids.length > 0) {
      await client.ackCredentialManage(ids);
    }
  };

  const controlTimer = setInterval(() => {
    if (stopping) return;
    void (async () => {
      try {
        const control = await client.control(controlCursor);
        controlCursor = Number(control.nextCursor ?? controlCursor);
        if (typeof control.nextPollIntervalMs === "number") {
          suggestedPollMs = control.nextPollIntervalMs;
        }
        rememberControl(control, cancelledTurns, acceptedAnswers, journal);
      } catch {
        // the main loop records poll failures
      }
    })();
  }, Math.max(250, Math.min(1000, config.pollIntervalMs || 2500)));

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const started = await client.heartbeat({
      start: true,
      version: "0.0.0",
      capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
    });
    epoch = Number(started.epoch ?? 1);
    journal.setInstallation(config.workerId, epoch, "started");
    applyHeartbeat(started);
    await applyCredentialRequests(started);
    reconcileLostReceipts(journal);
    await recoverOpenDispatches(client, journal, epoch, config.fixtureAdapter, config.grokAdapter);
    reconcileOrphanLocks(journal);
    cleanupStaleStaging(config.agentDataDir, journal.activeStagingPaths());
    console.log(`worker start: epoch ${epoch}`);
    workerLog(config.agentDataDir, "worker_start", { epoch, workerId: config.workerId });
    heartbeatTimer = setInterval(() => {
      if (stopping) return;
      void client
        .heartbeat({
          start: false,
          version: "0.0.0",
          capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
        })
        .then((heartbeat) => {
          applyHeartbeat(heartbeat);
          void applyCredentialRequests(heartbeat);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "unknown";
          console.error(`heartbeat failed: ${message}`);
          workerLog(config.agentDataDir, "heartbeat_failed", { message, workerId: config.workerId, epoch });
        });
    }, 4000);

    await staleJournalInteractions(client, journal, epoch);
    await reconcile(client, journal, epoch);
    await flushOutbox(client, journal, epoch);
    reconcileOrphanLocks(journal);
    await client.inventory(scanWorkspace(workspaceRoot, journal));
    await client.capabilities(pinnedCatalogue() as unknown as Record<string, unknown>);
    await publishCredentialStatus(client, journal, config.agentDataDir, config.fixtureAdapter);

    while (!stopping) {
      let idle = true;
      try {
        const heartbeat = await client.heartbeat({
          start: false,
          version: "0.0.0",
          capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
        });
        applyHeartbeat(heartbeat);
        await applyCredentialRequests(heartbeat);
        const control = await client.control(controlCursor);
        controlCursor = Number(control.nextCursor ?? controlCursor);
        if (typeof control.nextPollIntervalMs === "number") {
          suggestedPollMs = control.nextPollIntervalMs;
        }
        rememberControl(control, cancelledTurns, acceptedAnswers, journal);
        await reconcileRequested(control, client, journal, epoch, config.fixtureAdapter, config.grokAdapter);
        await flushOutbox(client, journal, epoch);
        if (config.fixtureAdapter) {
          const liveControl = await client.control(controlCursor);
          controlCursor = Number(liveControl.nextCursor ?? controlCursor);
          rememberControl(liveControl, cancelledTurns, acceptedAnswers, journal);
          await reconcileRequested(liveControl, client, journal, epoch, config.fixtureAdapter, config.grokAdapter);
        }
        const occupying = [...inFlight.values()].filter((item) => !item.waiting).length;
        const budget = journal.loadBudget();
        const parallelCap = Math.min(
          config.maxConcurrentSessions || 1,
          budget?.maxParallelSessions ?? (config.maxConcurrentSessions || 1),
        );
        const available = Math.max(0, parallelCap - occupying);
        const claimed = available > 0
          ? await client.claim(epoch, available)
          : { commands: [], nextPollIntervalMs: suggestedPollMs };
        if (typeof claimed.nextPollIntervalMs === "number") {
          suggestedPollMs = claimed.nextPollIntervalMs;
        }
        const commands = Array.isArray(claimed.commands) ? (claimed.commands as ClaimedCommand[]) : [];
        if (commands.length > 0) {
          idle = false;
          for (const command of commands) {
            let settle: () => void = () => undefined;
            const done = new Promise<void>((resolve) => {
              settle = resolve;
            });
            if (isNativeTurn(command.type)) {
              inFlight.set(command.id, { waiting: false, done });
            }
            const running = runCommandUntilSettled({
              command,
              client,
              journal,
              epoch,
              workspaceRoot,
              agentDataDir: config.agentDataDir,
              fixtureAdapter: config.fixtureAdapter,
              grokAdapter: config.grokAdapter,
              cancelledTurns,
              acceptedAnswers,
              markWaiting: (waiting) => {
                const current = inFlight.get(command.id);
                if (current) current.waiting = waiting;
              },
              stopping: () => stopping,
            }).catch((error: unknown) => {
              console.error(`command failed: ${error instanceof Error ? error.message : "unknown"}`);
            }).finally(() => {
              inFlight.delete(command.id);
              settle();
            });
            if (isNativeTurn(command.type)) {
              void running;
            } else {
              await running;
            }
          }
        }
        if (inFlight.size === 0) {
          await runQueuedTranscription(client, journal, config.agentDataDir);
        }
        if (inFlight.size > 0) idle = false;
        failures = 0;
      } catch (error) {
        failures += 1;
        const message = error instanceof Error ? error.message : "unknown";
        console.error(`worker poll failed: ${message}`);
        workerLog(config.agentDataDir, "poll_failed", { message, failures, workerId: config.workerId, epoch });
      }
      if (stopping) break;
      const delay = nextPollDelayMs({
        baseMs: suggestedPollMs || config.pollIntervalMs || 2500,
        idle,
        failing: failures > 0,
        failures,
      });
      await sleep(delay, () => stopping);
    }

    await staleJournalInteractions(client, journal, epoch);
    await Promise.race([
      Promise.allSettled([...inFlight.values()].map((item) => item.done)),
      sleep(5000, () => false),
    ]);
    await flushOutbox(client, journal, epoch);
    journal.setInstallation(config.workerId, epoch, "stopped");
    console.log("worker stop: checkpoint persisted");
    workerLog(config.agentDataDir, "worker_stop", { epoch, workerId: config.workerId });
  } finally {
    clearInterval(controlTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    journal.close();
    releaseLock();
  }
}

function isTransientControlPlaneError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return classifyFailure({ message }).class === "transient_transport";
}

async function withTransientRetry<T>(fn: () => Promise<T>, stopping?: () => boolean): Promise<T> {
  let failures = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof CrashWindowError || !isTransientControlPlaneError(error) || stopping?.() === true) {
        throw error;
      }
      failures += 1;
      console.error(`control plane unavailable: ${error instanceof Error ? error.message : "unknown"}`);
      await sleep(nextPollDelayMs({
        baseMs: 500,
        idle: false,
        failing: true,
        failures,
      }), () => stopping?.() === true);
    }
  }
}

async function runCommandUntilSettled(options: Parameters<typeof runCommand>[0]): Promise<void> {
  while (options.stopping?.() !== true) {
    try {
      await runCommand(options);
      return;
    } catch (error) {
      if (error instanceof CrashWindowError) {
        return;
      }
      if (!isTransientControlPlaneError(error)) {
        throw error;
      }
      console.error(`command interrupted by control plane: ${error instanceof Error ? error.message : "unknown"}`);
      await sleep(500, () => options.stopping?.() === true);
    }
  }
}

async function runCommand(options: {
  command: ClaimedCommand;
  client: ControlPlaneClient;
  journal: WorkerJournal;
  epoch: number;
  workspaceRoot: string;
  agentDataDir: string;
  fixtureAdapter: boolean;
  grokAdapter: string;
  cancelledTurns: Set<string>;
  acceptedAnswers: Map<string, Record<string, unknown>>;
  markWaiting: (waiting: boolean) => void;
  stopping?: () => boolean;
}): Promise<void> {
  const existing = options.journal.getDispatch(options.command.id);
  if (existing?.state === "succeeded" || existing?.state === "failed" || existing?.state === "rejected" || existing?.state === "cancelled" || existing?.state === "uncertain") {
    if (existing.receipt) {
      options.journal.enqueueEvent(existing.dispatchId, JSON.parse(existing.receipt) as unknown);
    }
    await withTransientRetry(() => options.client.reconcile(options.journal.completedReceipts(), options.epoch), options.stopping);
    await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), options.stopping);
    options.journal.markGitReceiptAcked(options.command.id);
    reconcileOrphanLocks(options.journal);
    return;
  }
  if (existing && (existing.state === "started" || existing.state === "dispatched")) {
    const classification = await classifyOpenDispatch(options.journal, existing, options.fixtureAdapter, options.grokAdapter);
    if (!shouldResend(classification)) {
      const receipt: Record<string, unknown> = {
        commandId: options.command.id,
        dispatchId: existing.dispatchId,
        classification,
      };
      if (classification === "known_complete" && existing.receipt) {
        receipt.event = JSON.parse(existing.receipt) as unknown;
      }
      await options.client.reconcile([receipt], options.epoch);
      return;
    }
  }

  const dispatchId = existing?.dispatchId && existing.state === "intent" ? existing.dispatchId : randomUUID();
  const scope = typeof options.command.payload.folderId === "string" ? options.command.payload.folderId : "workspace";
  const sessionId = typeof options.command.payload.sessionId === "string" ? options.command.payload.sessionId : "";
  const sessionStats = options.journal.sessionDispatchStats(sessionId);
  try {
    options.journal.startDispatch({
      commandId: options.command.id,
      dispatchId,
      attempt: options.command.attempt,
      fence: options.command.fencingGeneration,
      scope,
      state: "intent",
      receipt: null,
      sessionId,
      startMarker: `intent:${dispatchId}`,
    });
    maybeCrash("before_dispatch", process.env, options.command.payload ?? {});
    options.journal.markDispatchState(options.command.id, "started", { startMarker: `started:${dispatchId}` });
    await withTransientRetry(
      () => options.client.renew(options.command.id, options.command.fencingGeneration),
      options.stopping,
    );

  let executed: { status: string; result: Record<string, unknown>; receipt: Record<string, unknown>; folders?: unknown };
  if (isNativeTurn(options.command.type)) {
    const turnId = typeof options.command.payload.turnId === "string" ? options.command.payload.turnId : options.command.id;
    try {
      const liveControl = await options.client.control(0);
      rememberControl(liveControl, options.cancelledTurns, options.acceptedAnswers, options.journal);
    } catch {
      // cancel can still arrive from the control timer
    }
    if (options.fixtureAdapter) {
      const envDelay = Number(process.env.FIXTURE_DELAY_MS ?? "");
      const delayMs = typeof options.command.payload.delayMs === "number"
        ? options.command.payload.delayMs
        : (Number.isFinite(envDelay) && envDelay > 0 ? envDelay : 250);
      try {
        validateLocalSelection({
          model: options.command.payload.model ?? "fixture",
          mode: options.command.payload.mode,
          speed: options.command.payload.speed,
          effort: options.command.payload.effort,
          catalogueRevision: options.command.payload.catalogueRevision,
          allowFixture: true,
        });
        const budget = options.journal.loadBudget();
        childCannotChangeProfile("", options.command.payload.profileAlias);
        resolveDispatchProfile({
          agentDataDir: options.agentDataDir,
          alias: options.command.payload.profileAlias,
          model: options.command.payload.model ?? "fixture",
          mode: options.command.payload.mode,
          speed: options.command.payload.speed,
          effort: options.command.payload.effort,
          catalogueRevision: options.command.payload.catalogueRevision,
          allowFixture: true,
          budget,
          billedClass: budget?.billedClass ?? "unknown",
          sessionTurnCount: sessionStats.turnCount,
          sessionAgeSeconds: sessionStats.ageSeconds,
        });
      } catch (error) {
        executed = {
          status: "failed",
          result: {
            text: null,
            error: error instanceof Error ? error.message : "unsupported_capability",
            terminal: "failed",
            retryable: false,
          },
          receipt: { commandId: options.command.id, executed: false, reason: "unsupported_capability" },
        };
        const event = {
          eventId: dispatchId,
          commandId: options.command.id,
          fencingGeneration: options.command.fencingGeneration,
          attempt: options.command.attempt,
          status: executed.status,
          result: executed.result,
          receipt: executed.receipt,
        };
        options.journal.finishDispatch(options.command.id, executed.status, JSON.stringify(event));
        options.journal.enqueueEvent(dispatchId, event);
        await flushOutbox(options.client, options.journal, options.epoch);
        return;
      }
      try {
        validateAttachmentRefs(
          options.workspaceRoot,
          attachmentRefsFromPayload(options.command.payload ?? {}),
          rootsFromPayload(options.command.payload ?? {}),
          attachmentPolicyFromPayload(options.command.payload ?? {}),
        );
      } catch (error) {
        executed = {
          status: "failed",
          result: {
            text: null,
            error: error instanceof Error ? error.message : "attachment_unresolved",
            terminal: "failed",
            retryable: false,
          },
          receipt: { commandId: options.command.id, executed: false, reason: "attachment_unresolved" },
        };
        const event = {
          eventId: dispatchId,
          commandId: options.command.id,
          fencingGeneration: options.command.fencingGeneration,
          attempt: options.command.attempt,
          status: executed.status,
          result: executed.result,
          receipt: executed.receipt,
        };
        options.journal.finishDispatch(options.command.id, executed.status, JSON.stringify(event));
        options.journal.enqueueEvent(dispatchId, event);
        await flushOutbox(options.client, options.journal, options.epoch);
        return;
      }
      let gitGuard: GitGuard | null = null;
      let lockWaitPosted = false;
      try {
        const snapshot = parseScopeSnapshot(options.command.payload.scope);
        const resolved = resolveSessionScope(options.workspaceRoot, options.journal, snapshot, options.agentDataDir);
        gitGuard = await beginGitGuard({
          journal: options.journal,
          scope: resolved,
          workspaceRoot: options.workspaceRoot,
          sessionId,
          commandId: options.command.id,
          turnId,
          epoch: options.epoch,
          cancelled: () => options.cancelledTurns.has(turnId) || options.stopping?.() === true,
          markWaiting: (waiting) => {
            options.markWaiting(waiting);
            if (lockWaitPosted === waiting) return;
            lockWaitPosted = waiting;
            const event = {
              eventId: `${options.command.id}:lock:${waiting ? "wait" : "ready"}`,
              commandId: options.command.id,
              fencingGeneration: options.command.fencingGeneration,
              attempt: options.command.attempt,
              status: waiting ? "repository_lock_wait" : "repository_lock_ready",
            };
            options.journal.enqueueEvent(String(event.eventId), event);
            void flushOutbox(options.client, options.journal, options.epoch).catch((error: unknown) => {
              console.error(`lock event flush failed: ${error instanceof Error ? error.message : "unknown"}`);
            });
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "git_guard_failed";
        executed = {
          status: message === "cancelled" ? "cancelled" : "failed",
          result: {
            text: null,
            error: message,
            terminal: message === "cancelled" ? "cancelled" : "failed",
            retryable: false,
          },
          receipt: { commandId: options.command.id, executed: false, reason: message },
        };
        const event = {
          eventId: dispatchId,
          commandId: options.command.id,
          fencingGeneration: options.command.fencingGeneration,
          attempt: options.command.attempt,
          status: executed.status,
          result: executed.result,
          receipt: executed.receipt,
        };
        options.journal.finishDispatch(options.command.id, executed.status, JSON.stringify(event));
        options.journal.enqueueEvent(dispatchId, event);
        await flushOutbox(options.client, options.journal, options.epoch);
        return;
      }
      const fixtureText = typeof options.command.payload.text === "string" ? options.command.payload.text : "";
      try {
      options.journal.markDispatchState(options.command.id, "dispatched", { nativeId: `fixture:${options.command.id}` });
      options.journal.rememberDispatchNative(dispatchId, `fixture:${options.command.id}`);
      maybeCrash("after_dispatch", process.env, options.command.payload ?? {});
      if (fixtureText.includes("FIXTURE_THROTTLE")) {
        const alias = commandDispatchAlias(options.agentDataDir, options.command.payload.profileAlias);
        markProfileHealth(options.agentDataDir, alias, "throttled", "rate_throttle", null, new Date(Date.now() + 2000).toISOString());
        executed = {
          status: "failed",
          result: {
            text: null,
            error: "rate_throttle",
            terminal: "failed",
            retryable: true,
            failureClass: "rate_throttle",
            retryAfter: 2,
          },
          receipt: { commandId: options.command.id, executed: true, reason: "rate_throttle" },
        };
      } else if (fixtureText.includes("FIXTURE_AUTH")) {
        const alias = commandDispatchAlias(options.agentDataDir, options.command.payload.profileAlias);
        markProfileHealth(options.agentDataDir, alias, "auth_failed", "auth_failed");
        executed = {
          status: "failed",
          result: {
            text: null,
            error: "auth_failure",
            terminal: "failed",
            retryable: false,
            failureClass: "auth_failure",
          },
          receipt: { commandId: options.command.id, executed: true, reason: "auth_failure" },
        };
      } else if (fixtureText.includes("FIXTURE_QUOTA")) {
        const alias = commandDispatchAlias(options.agentDataDir, options.command.payload.profileAlias);
        markProfileHealth(
          options.agentDataDir,
          alias,
          "exhausted",
          "quota_exhausted",
          typeof options.command.payload.quotaResetAt === "string" ? options.command.payload.quotaResetAt : null,
        );
        executed = {
          status: "failed",
          result: {
            text: null,
            error: "quota_exhausted",
            terminal: "failed",
            retryable: false,
            failureClass: "quota_exhausted",
            quotaResetAt: typeof options.command.payload.quotaResetAt === "string" ? options.command.payload.quotaResetAt : null,
          },
          receipt: { commandId: options.command.id, executed: true, reason: "quota_exhausted" },
        };
      } else if (fixtureText.includes("FIXTURE_ASK")) {
        executed = await runFixtureWait({
          command: options.command,
          client: options.client,
          journal: options.journal,
          epoch: options.epoch,
          turnId,
          cancelled: () => options.cancelledTurns.has(turnId) || options.stopping?.() === true,
          acceptedAnswers: options.acceptedAnswers,
          markWaiting: options.markWaiting,
        });
      } else {
      let fixtureCwd = options.workspaceRoot;
      try {
        const snapshot = parseScopeSnapshot(options.command.payload.scope);
        fixtureCwd = resolveSessionScope(options.workspaceRoot, options.journal, snapshot, options.agentDataDir).cwd;
      } catch {
        fixtureCwd = options.workspaceRoot;
      }
      const turn = await runFixtureTurn({
        commandId: options.command.id,
        turnId,
        text: fixtureText,
        agentDataDir: options.agentDataDir,
        delayMs,
        cancelled: () => options.cancelledTurns.has(turnId) || options.stopping?.() === true,
        workspaceRoot: options.workspaceRoot,
        cwd: fixtureCwd,
        planFolder: resolvePlanFolder(options.command.payload ?? {}),
        mode: typeof options.command.payload.mode === "string" ? options.command.payload.mode : "agent",
        model: typeof options.command.payload.model === "string" ? options.command.payload.model : "fixture",
      });
      executed = { status: turn.status, result: turn.result, receipt: turn.receipt };
      }
      if (fixtureText.includes("FIXTURE_COMMIT") && executed.status === "succeeded") {
        try {
          const gitSummary = applyFixtureCommit({
            workspaceRoot: options.workspaceRoot,
            commandId: options.command.id,
            turnId,
            sessionId,
            journal: options.journal,
          });
          executed = {
            ...executed,
            result: { ...executed.result, gitSummary },
            receipt: { ...executed.receipt, gitSummary },
          };
        } catch (error) {
          executed = {
            status: "failed",
            result: {
              text: null,
              error: error instanceof Error ? error.message : "fixture_git_failed",
              terminal: "failed",
              retryable: false,
            },
            receipt: { commandId: options.command.id, executed: false, reason: "fixture_git_failed" },
          };
        }
      }
      if (
        requestedCrashWindow(process.env, options.command.payload ?? {}) === "after_commit"
        && !executed.result.gitSummary
      ) {
        options.journal.rememberGitReceipt({
          commandId: options.command.id,
          identity: "fixture",
          branch: "fixture",
          baselineHead: "fixture",
          resultingHead: "fixture",
          outcome: "no-op",
          success: true,
          pushed: false,
          pushSha: null,
        });
        executed = {
          ...executed,
          result: { ...executed.result, gitSummary: { repos: [{ identity: "fixture", outcome: "no-op" }] } },
        };
      }
      if (gitGuard) {
        try {
          const finished = finishGitGuard({
            journal: options.journal,
            guard: gitGuard,
            sessionId,
            commandId: options.command.id,
            turnId,
            expectCommit: fixtureText.includes("FIXTURE_COMMIT"),
            expectPush: false,
          });
          if (finished.summary.pause && executed.status === "succeeded") {
            executed = {
              status: "failed",
              result: {
                text: null,
                error: finished.summary.error ?? "git_guard_failed",
                terminal: "failed",
                retryable: false,
                gitSummary: finished.compact,
              },
              receipt: { commandId: options.command.id, executed: true, reason: finished.summary.error ?? "git_guard_failed", gitSummary: finished.compact },
            };
          } else if (!executed.result.gitSummary) {
            executed = {
              ...executed,
              result: { ...executed.result, gitSummary: finished.compact },
              receipt: { ...executed.receipt, gitSummary: finished.compact },
            };
          }
        } catch (error) {
          abortGitGuard(options.journal, options.command.id);
          throw error;
        }
      }
      } finally {
        abortGitGuard(options.journal, options.command.id);
      }
    } else if (options.grokAdapter === SIGNED_OFF_ADAPTER) {
      options.journal.markDispatchState(options.command.id, "dispatched");
      const turn = await runProductionTurn({
        commandId: options.command.id,
        turnId,
        payload: options.command.payload ?? {},
        workspaceRoot: options.workspaceRoot,
        agentDataDir: options.agentDataDir,
        journal: options.journal,
        downloadAttachment: (id) => options.client.downloadAttachment(id),
        cancelled: () => options.cancelledTurns.has(turnId) || options.stopping?.() === true,
        renew: async () => {
          try {
            await options.client.renew(options.command.id, options.command.fencingGeneration);
          } catch (error) {
            console.error(`lease renew failed: ${error instanceof Error ? error.message : "unknown"}`);
          }
        },
        bridge: {
          epoch: options.epoch,
          attempt: options.command.attempt,
          fencingGeneration: options.command.fencingGeneration,
          commandId: options.command.id,
          postEvent: async (event) => {
            options.journal.enqueueEvent(String(event.eventId), event);
            await flushOutbox(options.client, options.journal, options.epoch);
          },
          postArtifact: async (artifact) => {
            await options.client.artifacts(artifact);
          },
          takeAnswer: (nativeSessionId, nativeRequestId) => {
            const key = interactionAnswerKey(nativeSessionId, nativeRequestId);
            const stored = options.acceptedAnswers.get(key);
            if (!stored) return undefined;
            if (options.journal.interactionIsStale(options.command.id, nativeSessionId, nativeRequestId)) {
              return undefined;
            }
            const epoch = typeof stored.epoch === "number" ? stored.epoch : 0;
            const attempt = typeof stored.attempt === "number" ? stored.attempt : 0;
            if ((epoch !== 0 && epoch !== options.epoch) || (attempt !== 0 && attempt !== options.command.attempt)) {
              return undefined;
            }
            options.acceptedAnswers.delete(key);
            const answer = stored.answer && typeof stored.answer === "object"
              ? stored.answer as Record<string, unknown>
              : stored;
            return {
              ...answer,
              kind: typeof stored.kind === "string" ? stored.kind : undefined,
            };
          },
          markWaiting: options.markWaiting,
        },
      });
      executed = { status: turn.status, result: turn.result, receipt: turn.receipt };
      const failureClass = typeof turn.result.failureClass === "string" ? turn.result.failureClass : null;
      const alias = commandDispatchAlias(options.agentDataDir, options.command.payload.profileAlias);
      if (failureClass === "quota_exhausted") {
        markProfileHealth(
          options.agentDataDir,
          alias,
          "exhausted",
          "quota_exhausted",
          typeof turn.result.quotaResetAt === "string" ? turn.result.quotaResetAt : null,
        );
      } else if (failureClass === "auth_failure") {
        markProfileHealth(options.agentDataDir, alias, "auth_failed", "auth_failed");
      } else if (failureClass === "rate_throttle") {
        const retryAfter = typeof turn.result.retryAfter === "number" ? turn.result.retryAfter : 1;
        markProfileHealth(
          options.agentDataDir,
          alias,
          "throttled",
          "rate_throttle",
          null,
          new Date(Date.now() + Math.max(1, Math.min(60, retryAfter)) * 1000).toISOString(),
        );
      } else if (failureClass === "account_restriction") {
        markProfileHealth(options.agentDataDir, alias, "unavailable", "account_restriction");
      } else if (failureClass === "billing_disabled") {
        markProfileHealth(options.agentDataDir, alias, "unavailable", "billing_disabled");
      } else if (failureClass === "user_budget_stop") {
        markProfileHealth(options.agentDataDir, alias, "unavailable", "user_budget_stop");
      }
      options.journal.markDispatchState(options.command.id, "dispatched", {
        nativeId: typeof turn.result.nativeId === "string" ? turn.result.nativeId : undefined,
      });
      maybeCrash("after_dispatch", process.env, options.command.payload ?? {});
    } else {
      executed = {
        status: "failed",
        result: { text: null, error: "adapter_unavailable", terminal: "failed", retryable: false },
        receipt: { commandId: options.command.id, executed: false, reason: "adapter_unavailable" },
      };
    }
    executed = applyTurnArtifactChecks(options.workspaceRoot, options.command.payload ?? {}, executed);
  } else if (options.command.type === "workflow.discover") {
    executed = executeDiscoverCommand(options.workspaceRoot, options.command.payload ?? {}, options.command.id);
  } else if (options.command.type === "workflow.preview") {
    executed = executePreviewCommand(options.workspaceRoot, options.command.payload ?? {}, options.command.id);
  } else if (options.command.type === "attachment.list") {
    executed = await executeAttachmentList(options);
  } else if (options.command.type === "attachment.preview") {
    executed = await executeAttachmentPreview(options);
  } else if (options.command.type === "workspace.create_folder" || options.command.type === "workspace.clone_repo") {
    executed = executeWorkspaceCommand({
      type: options.command.type,
      payload: options.command.payload ?? {},
      workspaceRoot: options.workspaceRoot,
      journal: options.journal,
      commandId: options.command.id,
    });
    if (executed.folders) {
      try {
        await options.client.inventory(executed.folders as never);
      } catch {
        executed = {
          status: "failed",
          result: { ...(executed.result ?? {}), error: "inventory_refresh_failed", inventoryRefreshed: false },
          receipt: { ...(executed.receipt ?? {}), inventoryRefreshed: false, reason: "inventory_refresh_failed" },
        };
      }
    }
  } else {
    executed = executeFixtureCommand({
      type: options.command.type,
      payload: options.command.payload ?? {},
      workspaceRoot: options.workspaceRoot,
      agentDataDir: options.agentDataDir,
      journal: options.journal,
      commandId: options.command.id,
    });
    if (executed.folders) {
      await options.client.inventory(executed.folders as never);
    }
  }
  if (
    (options.command.type === "session.turn" || options.command.type === "workflow.prompt")
    && executed.status === "succeeded"
  ) {
    const alias = commandDispatchAlias(options.agentDataDir, options.command.payload.profileAlias);
    const current = loadProfiles(options.agentDataDir).find((profile) => profile.alias === alias);
    if (current?.health === "exhausted") {
      markProfileHealth(options.agentDataDir, alias, "ready", null);
    }
  }
  const event = {
    eventId: dispatchId,
    commandId: options.command.id,
    fencingGeneration: options.command.fencingGeneration,
    attempt: options.command.attempt,
    status: executed.status === "uncertain" ? "failed" : executed.status,
    result: executed.result,
    receipt: executed.receipt,
  };
  if (executed.result.gitSummary) {
    maybeCrash("after_commit", process.env, options.command.payload ?? {});
  }
  options.journal.finishDispatch(options.command.id, executed.status, JSON.stringify(event));
  options.journal.enqueueEvent(dispatchId, event);
  maybeCrash("before_ack", process.env, options.command.payload ?? {});
  await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), options.stopping);
  options.journal.markGitReceiptAcked(options.command.id);
  reconcileOrphanLocks(options.journal);
  } catch (error) {
    if (error instanceof CrashWindowError) {
      return;
    }
    throw error;
  }
}

async function flushOutbox(client: ControlPlaneClient, journal: WorkerJournal, epoch: number): Promise<void> {
  const pending = journal.pendingEvents();
  if (pending.length === 0) return;
  const response = await client.events(
    epoch,
    pending.map((item) => item.payload),
  );
  const results = Array.isArray(response.results) ? response.results : [];
  const byId = new Map<string, { accepted?: boolean; duplicate?: boolean }>();
  for (const result of results) {
    if (result && typeof result === "object" && typeof (result as { eventId?: unknown }).eventId === "string") {
      byId.set((result as { eventId: string }).eventId, result as { accepted?: boolean; duplicate?: boolean });
    }
  }
  pending.forEach((item, index) => {
    const result = byId.get(item.eventId) ?? (results[index] as { accepted?: boolean; duplicate?: boolean } | undefined);
    if (result?.accepted || result?.duplicate) {
      journal.ackEvent(item.eventId);
    }
  });
}

function receiptBatches(receipts: Array<Record<string, unknown>>, maxBytes = 48000): Array<Array<Record<string, unknown>>> {
  const batches: Array<Array<Record<string, unknown>>> = [];
  let current: Array<Record<string, unknown>> = [];
  let size = 2;
  for (const receipt of receipts) {
    const encoded = JSON.stringify(receipt).length + 1;
    if (current.length > 0 && size + encoded > maxBytes) {
      batches.push(current);
      current = [];
      size = 2;
    }
    current.push(receipt);
    size += encoded;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

async function reconcile(client: ControlPlaneClient, journal: WorkerJournal, epoch: number): Promise<void> {
  const gitReceipts = unmatchedGitReceipts(journal);
  const gitCommandIds = new Set(gitReceipts.map((item) => String(item.commandId ?? "")));
  const receipts = [...journal.completedReceipts(), ...gitReceipts];
  for (const batch of receiptBatches(receipts)) {
    const response = await client.reconcile(batch, epoch);
    const resolved = Array.isArray(response.resolved) ? response.resolved : [];
    for (const item of resolved) {
      if (!item || typeof item !== "object" || typeof (item as { commandId?: unknown }).commandId !== "string") {
        continue;
      }
      const commandId = (item as { commandId: string }).commandId;
      const hasReceipt = (item as { hasReceipt?: unknown }).hasReceipt === true;
      const recovered = (item as { recovered?: unknown }).recovered === true;
      if (hasReceipt || (recovered && gitCommandIds.has(commandId))) {
        journal.markGitReceiptAcked(commandId);
      }
    }
  }
  await flushOutbox(client, journal, epoch);
  reconcileOrphanLocks(journal);
}

async function recoverOpenDispatches(
  client: ControlPlaneClient,
  journal: WorkerJournal,
  epoch: number,
  fixtureAdapter: boolean,
  grokAdapter: string,
): Promise<void> {
  const open = journal.openDispatches();
  if (open.length === 0) return;
    const receipts = [];
    for (const dispatch of open) {
      const classification = await classifyOpenDispatch(journal, dispatch, fixtureAdapter, grokAdapter);
      journal.markDispatchState(dispatch.commandId, dispatch.state, { classification });
      const receipt: Record<string, unknown> = {
        commandId: dispatch.commandId,
        dispatchId: dispatch.dispatchId,
        classification,
      };
      if (classification === "known_complete" && dispatch.receipt) {
        receipt.event = JSON.parse(dispatch.receipt) as unknown;
      }
      receipts.push(receipt);
    }
  await client.reconcile(receipts, epoch);
}

async function classifyOpenDispatch(
  journal: WorkerJournal,
  dispatch: { commandId: string; dispatchId: string; state: string; nativeId?: string | null; receipt: string | null },
  fixtureAdapter: boolean,
  grokAdapter: string,
): Promise<DispatchClass> {
  let inspect: DispatchClass | null = null;
  const nativeId = dispatch.nativeId ?? journal.dispatchNative(dispatch.dispatchId);
  if (!fixtureAdapter && grokAdapter === SIGNED_OFF_ADAPTER && nativeId) {
    const adapter = new GrokAcpAdapter(journal);
    const storedDispatch = journal.getDispatch(dispatch.commandId);
    const appSessionId = storedDispatch?.sessionId || dispatch.commandId;
    const storedNative = journal.nativeSession(appSessionId);
    const inspected = await adapter.inspectTurn({
      appSessionId,
      nativeSessionId: nativeId,
      adapterVersion: "2.0.21",
      authIdentityRef: storedNative?.authIdentityRef ?? "cached-grok-login",
    }, dispatch.dispatchId);
    inspect = inspected.classification;
  }
  const gitReceipts = journal.listGitReceipts().filter((item) => item.commandId === dispatch.commandId);
  const unmatchedRemote = gitReceipts.some((item) => {
    const receipt = item.receipt;
    if (receipt.pushed !== true || typeof receipt.pushSha !== "string" || typeof receipt.workTree !== "string") return false;
    const remote = typeof receipt.remote === "string" ? receipt.remote : "origin";
    const branch = typeof receipt.branch === "string" ? receipt.branch : "";
    const sha = remoteSha(receipt.workTree, remote, branch);
    return sha !== null && sha !== receipt.pushSha;
  });
  return classifyDispatch({
    journalState: dispatch.state,
    hasNativeId: Boolean(nativeId),
    hasTerminalReceipt: Boolean(dispatch.receipt),
    inspect,
    gitReceiptWithoutServerAck: gitReceipts.some((item) => !item.acked) && dispatch.state !== "intent",
    unmatchedRemoteRef: unmatchedRemote,
    localEditsWithoutReceipt: commandHasUnackedLocalEdits(journal, dispatch.commandId),
  });
}

function unmatchedGitReceipts(journal: WorkerJournal): Array<Record<string, unknown>> {
  return journal.listGitReceipts()
    .filter((item) => !item.acked)
    .map((item) => {
      const dispatch = journal.getDispatch(item.commandId);
      const receipt: Record<string, unknown> = {
        commandId: item.commandId,
        dispatchId: dispatch?.dispatchId,
        classification: dispatch?.receipt ? "known_complete" : "uncertain",
        gitSummary: { repos: [item.receipt] },
      };
      if (dispatch?.receipt) {
        receipt.event = JSON.parse(dispatch.receipt) as unknown;
      }
      return receipt;
    });
}

async function reconcileRequested(
  control: Record<string, unknown>,
  client: ControlPlaneClient,
  journal: WorkerJournal,
  epoch: number,
  fixtureAdapter: boolean,
  grokAdapter: string,
): Promise<void> {
  const messages = Array.isArray(control.messages) ? control.messages : [];
  const receipts: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const item = message as { kind?: unknown; payload?: unknown };
    if (item.kind !== "reconcile" || !item.payload || typeof item.payload !== "object") continue;
    const commandId = (item.payload as { commandId?: unknown }).commandId;
    if (typeof commandId !== "string" || commandId === "") continue;
    const dispatch = journal.getDispatch(commandId);
    if (!dispatch) {
      receipts.push({ commandId, classification: "uncertain" });
      continue;
    }
    const classification = dispatch.receipt
      ? "known_complete"
      : await classifyOpenDispatch(journal, dispatch, fixtureAdapter, grokAdapter);
    const receipt: Record<string, unknown> = {
      commandId,
      dispatchId: dispatch.dispatchId,
      classification,
    };
    if (classification === "known_complete" && dispatch.receipt) {
      receipt.event = JSON.parse(dispatch.receipt) as unknown;
    }
    receipts.push(receipt);
  }
  if (receipts.length > 0) {
    await client.reconcile(receipts, epoch);
  }
}

function rememberControl(
  control: Record<string, unknown>,
  cancelledTurns: Set<string>,
  acceptedAnswers: Map<string, Record<string, unknown>>,
  journal?: WorkerJournal,
): void {
  const messages = Array.isArray(control.messages) ? control.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const item = message as { kind?: unknown; turnId?: unknown; sessionId?: unknown; payload?: unknown };
    if (item.kind === "cancel" && typeof item.turnId === "string") {
      cancelledTurns.add(item.turnId);
    }
    if (item.kind === "handoff" && journal) {
      const sessionId = typeof item.sessionId === "string"
        ? item.sessionId
        : (item.payload && typeof item.payload === "object" && typeof (item.payload as { sessionId?: unknown }).sessionId === "string"
          ? (item.payload as { sessionId: string }).sessionId
          : "");
      if (sessionId !== "") journal.forgetNativeSession(sessionId);
    }
    if (item.kind === "approve_dirty_baseline" && journal) {
      const sessionId = typeof item.sessionId === "string"
        ? item.sessionId
        : (item.payload && typeof item.payload === "object" && typeof (item.payload as { sessionId?: unknown }).sessionId === "string"
          ? (item.payload as { sessionId: string }).sessionId
          : "");
      if (sessionId !== "") journal.approveDirtyBaseline(sessionId);
    }
    if (item.kind === "interaction_answer" && item.payload && typeof item.payload === "object") {
      const payload = item.payload as {
        nativeRequestId?: unknown;
        nativeSessionId?: unknown;
        epoch?: unknown;
        attempt?: unknown;
        kind?: unknown;
        answer?: unknown;
      };
      if (typeof payload.nativeRequestId === "string" && payload.answer && typeof payload.answer === "object") {
        const nativeSessionId = typeof payload.nativeSessionId === "string" ? payload.nativeSessionId : "";
        const commandId = typeof (payload as { commandId?: unknown }).commandId === "string"
          ? (payload as { commandId: string }).commandId
          : "";
        if (journal?.interactionIsStale(commandId, nativeSessionId, payload.nativeRequestId)) {
          continue;
        }
        acceptedAnswers.set(interactionAnswerKey(nativeSessionId, payload.nativeRequestId), {
          nativeRequestId: payload.nativeRequestId,
          nativeSessionId,
          epoch: typeof payload.epoch === "number" ? payload.epoch : 0,
          attempt: typeof payload.attempt === "number" ? payload.attempt : 0,
          kind: typeof payload.kind === "string" ? payload.kind : "",
          answer: payload.answer as Record<string, unknown>,
        });
      }
    }
  }
}

async function staleJournalInteractions(
  client: ControlPlaneClient,
  journal: WorkerJournal,
  epoch: number,
): Promise<void> {
  for (const pending of journal.pendingInteractions()) {
    journal.markInteractionState(pending.nativeSessionId, pending.nativeRequestId, "stale", "", pending.commandId);
    if (pending.commandId === "") continue;
    const event = {
      eventId: `${pending.commandId}:stale:${pending.nativeRequestId}`,
      commandId: pending.commandId,
      fencingGeneration: pending.fencingGeneration,
      attempt: pending.attempt,
      status: "interaction_stale",
      nativeRequestId: pending.nativeRequestId,
      nativeSessionId: pending.nativeSessionId,
    };
    journal.enqueueEvent(String(event.eventId), event);
  }
  await flushOutbox(client, journal, epoch);
}

async function runFixtureWait(options: {
  command: ClaimedCommand;
  client: ControlPlaneClient;
  journal: WorkerJournal;
  epoch: number;
  turnId: string;
  cancelled: () => boolean;
  acceptedAnswers: Map<string, Record<string, unknown>>;
  markWaiting: (waiting: boolean) => void;
}): Promise<{ status: string; result: Record<string, unknown>; receipt: Record<string, unknown> }> {
  const nativeSessionId = `fixture:${options.command.id}`;
  const nativeRequestId = "fixture-ask";
  options.journal.rememberInteraction({
    nativeRequestId,
    kind: "question",
    method: "_x.ai/ask_user_question",
    nativeSessionId,
    commandId: options.command.id,
    epoch: options.epoch,
    attempt: options.command.attempt,
    fencingGeneration: options.command.fencingGeneration,
    schema: {
      questions: [{
        id: "fixture_note",
        question: "Continue?",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        multiSelect: false,
      }],
    },
  });
  const requested = {
    eventId: `${options.command.id}:ask:${nativeRequestId}`,
    commandId: options.command.id,
    fencingGeneration: options.command.fencingGeneration,
    attempt: options.command.attempt,
    status: "interaction_requested",
    kind: "question",
    nativeRequestId,
    nativeSessionId,
    method: "_x.ai/ask_user_question",
    schema: {
      questions: [{
        id: "fixture_note",
        question: "Continue?",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        multiSelect: false,
      }],
    },
  };
  options.journal.enqueueEvent(String(requested.eventId), requested);
  await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), options.cancelled);
  options.markWaiting(true);
  const fixtureText = typeof options.command.payload.text === "string" ? options.command.payload.text : "";
  if (fixtureText.includes("FIXTURE_TIMEOUT")) {
    const stale = {
      eventId: `${options.command.id}:stale:${nativeRequestId}`,
      commandId: options.command.id,
      fencingGeneration: options.command.fencingGeneration,
      attempt: options.command.attempt,
      status: "interaction_stale",
      staleReason: "provider_timeout",
      nativeRequestId,
      nativeSessionId,
    };
    options.journal.enqueueEvent(String(stale.eventId), stale);
    await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), () => false);
    options.markWaiting(false);
    return {
      status: "uncertain",
      result: { text: null, error: "provider_timeout", terminal: "uncertain", retryable: false, failureClass: "provider_timeout" },
      receipt: { commandId: options.command.id, executed: true, reason: "provider_timeout" },
    };
  }
  const renewTimer = setInterval(() => {
    void options.client.renew(options.command.id, options.command.fencingGeneration).catch(() => undefined);
  }, 8000);
  try {
    while (!options.cancelled()) {
      let liveControl: Record<string, unknown>;
      try {
        liveControl = await options.client.control(0);
      } catch (error) {
        if (!isTransientControlPlaneError(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      rememberControl(liveControl, new Set<string>(), options.acceptedAnswers, options.journal);
      const answer = options.acceptedAnswers.get(interactionAnswerKey(nativeSessionId, nativeRequestId));
      if (answer) {
        const epoch = typeof answer.epoch === "number" ? answer.epoch : 0;
        const attempt = typeof answer.attempt === "number" ? answer.attempt : 0;
        if ((epoch !== 0 && epoch !== options.epoch) || (attempt !== 0 && attempt !== options.command.attempt)) {
          options.acceptedAnswers.delete(interactionAnswerKey(nativeSessionId, nativeRequestId));
          continue;
        }
        options.acceptedAnswers.delete(interactionAnswerKey(nativeSessionId, nativeRequestId));
        const ack = {
          eventId: `${options.command.id}:ack:${nativeRequestId}`,
          commandId: options.command.id,
          fencingGeneration: options.command.fencingGeneration,
          attempt: options.command.attempt,
          status: "interaction_acknowledged",
          kind: "question",
          nativeRequestId,
          nativeSessionId,
        };
        options.journal.enqueueEvent(String(ack.eventId), ack);
        await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), options.cancelled);
        options.journal.markInteractionState(nativeSessionId, nativeRequestId, "acknowledged", "", options.command.id);
        return {
          status: "succeeded",
          result: { text: "Fixture reply: answered", error: null, terminal: "succeeded", retryable: false },
          receipt: { commandId: options.command.id, executed: true },
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const stale = {
      eventId: `${options.command.id}:stale:${nativeRequestId}`,
      commandId: options.command.id,
      fencingGeneration: options.command.fencingGeneration,
      attempt: options.command.attempt,
      status: "interaction_stale",
      nativeRequestId,
      nativeSessionId,
    };
    options.journal.enqueueEvent(String(stale.eventId), stale);
    await withTransientRetry(() => flushOutbox(options.client, options.journal, options.epoch), () => false);
    return {
      status: "uncertain",
      result: { text: null, error: "interaction_runtime_lost", terminal: "uncertain", retryable: false },
      receipt: { commandId: options.command.id, executed: true, reason: "interrupted" },
    };
  } finally {
    clearInterval(renewTimer);
    options.markWaiting(false);
  }
}

function isNativeTurn(type: string): boolean {
  return type === "session.turn" || type === "workflow.prompt";
}

function scopeRoots(payload: Record<string, unknown>): Array<{ folderId: string; relativePath: string }> {
  const snapshot = payload.scopeSnapshot;
  if (!snapshot || typeof snapshot !== "object") return [];
  const roots = (snapshot as Record<string, unknown>).roots;
  if (!Array.isArray(roots)) return [];
  return roots.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if (typeof record.folderId !== "string" || typeof record.relativePath !== "string") return [];
    return [{ folderId: record.folderId, relativePath: record.relativePath }];
  });
}

async function executeAttachmentList(options: {
  command: ClaimedCommand;
  client: ControlPlaneClient;
  workspaceRoot: string;
}): Promise<{ status: string; result: Record<string, unknown>; receipt: Record<string, unknown> }> {
  try {
    const sessionId = typeof options.command.payload.sessionId === "string" ? options.command.payload.sessionId : "";
    const files = listAttachableFiles({
      workspaceRoot: options.workspaceRoot,
      roots: scopeRoots(options.command.payload ?? {}),
    });
    await options.client.publishAttachmentList({ sessionId, files });
    return {
      status: "succeeded",
      result: { files: files.length },
      receipt: { commandId: options.command.id, executed: true, files: files.length },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "list_failed";
    return {
      status: "failed",
      result: { error: reason, terminal: "failed", retryable: false },
      receipt: { commandId: options.command.id, executed: false, reason },
    };
  }
}

async function executeAttachmentPreview(options: {
  command: ClaimedCommand;
  client: ControlPlaneClient;
  journal: WorkerJournal;
  workspaceRoot: string;
  agentDataDir: string;
}): Promise<{ status: string; result: Record<string, unknown>; receipt: Record<string, unknown> }> {
  try {
    const payload = options.command.payload ?? {};
    const attachmentId = typeof payload.attachmentId === "string" ? payload.attachmentId : "";
    const expectedHash = typeof payload.contentHash === "string" ? payload.contentHash : "";
    const expectedSize = typeof payload.byteSize === "number" ? payload.byteSize : 0;
    let preview;
    if (typeof payload.relativePath === "string" && payload.relativePath !== "") {
      preview = previewWorkspaceFile({
        workspaceRoot: options.workspaceRoot,
        relativePath: payload.relativePath,
        expectedHash,
      });
      const roots = scopeRoots(payload);
      if (roots.length > 0) {
        const allowed = roots.some((root) => payload.relativePath === root.relativePath || String(payload.relativePath).startsWith(`${root.relativePath}/`));
        if (!allowed) {
          throw new Error("out_of_scope");
        }
      }
    } else {
      const downloaded = await options.client.downloadAttachment(attachmentId);
      const staged = stageBytes({
        agentDataDir: options.agentDataDir,
        id: attachmentId,
        bytes: downloaded.bytes,
        expectedHash,
        expectedSize,
      });
      options.journal.recordAttachmentReceipt({
        id: `${options.command.id}:preview-download`,
        kind: "download",
        attachmentId,
        hash: staged.hash,
        size: staged.size,
        stagingPath: staged.path,
        status: "staged",
      });
      const text = downloaded.bytes.toString("utf8");
      if (text.includes("<script") || text.toLowerCase().includes("<html")) {
        throw new Error("untrusted_html");
      }
      preview = {
        relativePath: typeof payload.displayName === "string" ? payload.displayName : attachmentId,
        contentHash: `sha256:${staged.hash}`,
        size: staged.size,
        preview: text.slice(0, 24000),
        previewTruncated: text.length > 24000,
      };
    }
    await options.client.artifacts({
      attachmentId,
      contentHash: preview.contentHash,
      size: preview.size,
      preview: preview.preview,
      previewTruncated: preview.previewTruncated,
    });
    return {
      status: "succeeded",
      result: preview,
      receipt: { commandId: options.command.id, executed: true, size: preview.size },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "preview_failed";
    return {
      status: "failed",
      result: { error: reason, terminal: "failed", retryable: false },
      receipt: { commandId: options.command.id, executed: false, reason },
    };
  }
}

async function runQueuedTranscription(
  client: ControlPlaneClient,
  journal: WorkerJournal,
  agentDataDir: string,
): Promise<void> {
  const claimed = await client.claimTranscription();
  const job = claimed.job && typeof claimed.job === "object" ? claimed.job as Record<string, unknown> : null;
  if (!job || typeof job.id !== "string" || typeof job.audioAttachmentId !== "string") {
    return;
  }
  const workDir = join(agentDataDir, "transcriptions", job.id);
  try {
    journal.recordAttachmentReceipt({
      id: `${job.id}:start`,
      kind: "transcription_start",
      attachmentId: job.audioAttachmentId,
      status: "running",
    });
    await client.markTranscriptionRunning(job.id);
    const downloaded = await client.downloadAttachment(job.audioAttachmentId);
    const staged = stageBytes({
      agentDataDir,
      id: job.audioAttachmentId,
      bytes: downloaded.bytes,
      expectedHash: downloaded.hash,
      expectedSize: downloaded.size,
    });
    journal.recordAttachmentReceipt({
      id: `${job.id}:download`,
      kind: "download",
      attachmentId: job.audioAttachmentId,
      hash: staged.hash,
      size: staged.size,
      stagingPath: staged.path,
      status: "staged",
    });
    const transcript = transcribeLocal({
      audioPath: staged.path,
      language: typeof job.language === "string" ? job.language : "auto",
      workDir,
    });
    await client.completeTranscription(job.id, transcript);
    journal.recordAttachmentReceipt({
      id: `${job.id}:complete`,
      kind: "transcription_complete",
      attachmentId: job.audioAttachmentId,
      status: "succeeded",
    });
    try {
      unlinkSync(staged.path);
      journal.recordAttachmentReceipt({
        id: `${job.id}:audio-deleted`,
        kind: "audio_deletion",
        attachmentId: job.audioAttachmentId,
        status: "deleted",
      });
    } catch {
      // retention may keep the staged copy
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "transcription_failed";
    await client.failTranscription(job.id, `${describeSpeech()} ${reason}`.slice(0, 191));
  }
}

function executePreviewCommand(
  workspaceRoot: string,
  payload: Record<string, unknown>,
  commandId: string,
): { status: string; result: Record<string, unknown>; receipt: Record<string, unknown> } {
  try {
    const preview = previewWorkspaceFile({
      workspaceRoot,
      relativePath: typeof payload.relativePath === "string" ? payload.relativePath : "",
      expectedHash: typeof payload.contentHash === "string" ? payload.contentHash : undefined,
    });
    return {
      status: "succeeded",
      result: {
        relativePath: preview.relativePath,
        contentHash: preview.contentHash,
        size: preview.size,
        preview: preview.preview,
        previewTruncated: preview.previewTruncated,
        rootId: typeof payload.rootId === "string" ? payload.rootId : null,
      },
      receipt: { commandId, executed: true, size: preview.size, previewTruncated: preview.previewTruncated },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "preview_failed";
    return {
      status: "failed",
      result: { error: reason, terminal: "failed", retryable: false },
      receipt: { commandId, executed: false, reason },
    };
  }
}

function executeDiscoverCommand(
  workspaceRoot: string,
  payload: Record<string, unknown>,
  commandId: string,
): { status: string; result: Record<string, unknown>; receipt: Record<string, unknown> } {
  try {
    const files = discoverFiles({
      workspaceRoot,
      rootId: typeof payload.rootId === "string" ? payload.rootId : "",
      rootRelative: typeof payload.rootRelative === "string" ? payload.rootRelative : "",
      glob: typeof payload.glob === "string" ? payload.glob : "",
      sort: payload.sort === "name" || payload.sort === "numeric" || payload.sort === "natural" ? payload.sort : "natural",
      minItems: typeof payload.minItems === "number" ? payload.minItems : 0,
      maxItems: typeof payload.maxItems === "number" ? payload.maxItems : undefined,
      requireContiguousIndex: payload.requireContiguousIndex === true,
      exclude: Array.isArray(payload.exclude) ? payload.exclude.filter((item): item is string => typeof item === "string") : [],
      runDirectory: typeof payload.runDirectory === "string" ? payload.runDirectory : undefined,
      masterBasename: typeof payload.masterBasename === "string" ? payload.masterBasename : undefined,
    });
    return {
      status: "succeeded",
      result: { files, count: files.length, frozen: true },
      receipt: { commandId, executed: true, count: files.length },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "discovery_failed";
    return {
      status: "failed",
      result: { files: [], count: 0, error: reason, terminal: "failed", retryable: false },
      receipt: { commandId, executed: false, reason },
    };
  }
}

function applyTurnArtifactChecks(
  workspaceRoot: string,
  payload: Record<string, unknown>,
  executed: { status: string; result: Record<string, unknown>; receipt: Record<string, unknown> },
): { status: string; result: Record<string, unknown>; receipt: Record<string, unknown> } {
  if (executed.status !== "succeeded") {
    return executed;
  }
  const result = { ...executed.result };
  if (attachmentPolicyFromPayload(payload) === "reread") {
    const refs = attachmentRefsFromPayload(payload);
    if (refs[0] && typeof refs[0].relativePath === "string") {
      result.attachment = currentAttachmentMeta(workspaceRoot, refs[0].relativePath);
    }
  }
  const artifact = result.artifact && typeof result.artifact === "object" ? result.artifact as Record<string, unknown> : null;
  if (typeof payload.planDirectory === "string" && payload.planDirectory !== "" && artifact && typeof artifact.relativePath === "string") {
    try {
      const placed = placePlanInDirectory({
        workspaceRoot,
        sourceRelativePath: artifact.relativePath,
        destinationDirectory: payload.planDirectory,
        rootId: typeof artifact.rootId === "string" ? artifact.rootId : "",
      });
      result.artifact = placed;
      result.planCopy = {
        sourceRelativePath: artifact.relativePath,
        destinationRelativePath: placed.relativePath,
        sourceHash: placed.sourceHash,
        destinationHash: placed.destinationHash,
        copied: placed.copied,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "plan_copy_failed";
      return {
        status: "failed",
        result: { ...result, error: reason, terminal: "failed", retryable: false },
        receipt: { ...executed.receipt, reason },
      };
    }
  }
  const expected = Array.isArray(payload.expectedArtifacts) ? payload.expectedArtifacts : [];
  const planDirectory = typeof payload.planDirectory === "string" ? payload.planDirectory.replace(/^\/+|\/+$/g, "") : "";
  if (planDirectory !== "") {
    for (const item of expected) {
      if (typeof item !== "string" || !item.includes("/") || item.startsWith(`${planDirectory}/`) || item === planDirectory) {
        continue;
      }
      try {
        const placed = placePlanInDirectory({
          workspaceRoot,
          sourceRelativePath: item,
          destinationDirectory: planDirectory,
          rootId: typeof payload.rootId === "string" ? payload.rootId : "",
        });
        result.planCopy = {
          sourceRelativePath: item,
          destinationRelativePath: placed.relativePath,
          sourceHash: placed.sourceHash,
          destinationHash: placed.destinationHash,
          copied: placed.copied,
        };
        result.artifact = placed;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "plan_copy_failed";
        if (reason === "plan_artifact_missing" || /ENOENT|no such file/i.test(reason)) {
          continue;
        }
        return {
          status: "failed",
          result: { ...result, error: reason, terminal: "failed", retryable: false },
          receipt: { ...executed.receipt, reason },
        };
      }
    }
  }
  const verified: Array<Record<string, unknown>> = [];
  for (const item of expected) {
    if (typeof item !== "string" || item === "") {
      continue;
    }
    const token = item.toLowerCase();
    if (token === "git" || token === "git_receipt" || token === "commit") {
      continue;
    }
    const currentArtifact = result.artifact && typeof result.artifact === "object" ? result.artifact as Record<string, unknown> : null;
    const artifactPath = currentArtifact && typeof currentArtifact.relativePath === "string" ? currentArtifact.relativePath : "";
    const candidate = item.includes("/") ? item : (artifactPath.endsWith(`/${item}`) || artifactPath === item ? artifactPath : item);
    try {
      verified.push(verifyExpectedArtifact(workspaceRoot, candidate));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "expected_artifact_missing";
      return {
        status: "failed",
        result: { ...result, error: reason, terminal: "failed", retryable: false, verifiedArtifacts: verified },
        receipt: { ...executed.receipt, reason },
      };
    }
  }
  if (verified.length > 0) {
    result.verifiedArtifacts = verified;
  }
  return { ...executed, result };
}

async function publishCredentialStatus(
  client: ControlPlaneClient,
  journal: WorkerJournal,
  agentDataDir: string,
  fixtureAdapter: boolean,
): Promise<void> {
  const payload = fixtureAdapter
    ? {
        profiles: [
          {
            alias: "cached-login",
            method: "cached_login",
            maskedIdentifier: "cached Grok login",
            accountAllowanceRef: null,
            allowanceKnown: false,
            capabilities: { models: ["grok-4.7", "grok-4.6", "composer-2.5"], speed: ["standard", "fast"], effort: ["low", "medium", "high", "xhigh"] },
            health: "ready",
            enabled: true,
            permittedModels: ["grok-4.7", "grok-4.6", "composer-2.5"],
            allowFast: false,
            allowPaidThirdParty: false,
            priority: 10,
            policyGroup: null,
            lastCheckAt: new Date().toISOString(),
            usage: null,
            resetAt: null,
            remainingQuotaStatus: "unknown",
            blockedReason: null,
          },
        ],
        providerSpendingPolicy: {
          status: "unverified",
          notes: "Fixture runtime does not query provider usage. Remaining quota stays unknown.",
        },
      }
    : publishPayload(agentDataDir, { ...process.env, AGENTATOR_CREDENTIAL_PROBE: process.env.AGENTATOR_CREDENTIAL_PROBE ?? "1" });
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  for (const profile of profiles) {
    if (!profile || typeof profile !== "object") continue;
    const row = profile as Record<string, unknown>;
    if (typeof row.alias === "string") {
      journal.rememberCredentialHint(
        row.alias,
        typeof row.health === "string" ? row.health : "unknown",
        "unknown",
        {
          usage: row.usage ?? null,
          resetAt: typeof row.resetAt === "string" ? row.resetAt : null,
          blockedReason: typeof row.blockedReason === "string" ? row.blockedReason : null,
        },
      );
    }
  }
  const published = await client.credentialStatus(payload);
  if (published.budget) {
    journal.rememberBudget(published.budget);
  }
  if (Array.isArray(published.items)) {
    applyRemotePolicy(agentDataDir, published.items);
  }
}

function interactionAnswerKey(nativeSessionId: string, nativeRequestId: string): string {
  return `${nativeSessionId}:${nativeRequestId}`;
}

function sleep(ms: number, stopped: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (stopped() || Date.now() - started >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, 100);
  });
}
