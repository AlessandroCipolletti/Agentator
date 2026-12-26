import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { loadWorkerConfig, loadWorkerEnv } from "./config/index.js";
import { ControlPlaneClient } from "./control-plane/client.js";
import { nextPollDelayMs } from "./control-plane/poll.js";
import { executeFixtureCommand } from "./execution/fixture.js";
import { attachmentPolicyFromPayload, attachmentRefsFromPayload, currentAttachmentMeta, rootsFromPayload, validateAttachmentRefs } from "./execution/attachments.js";
import { runProductionTurn } from "./execution/turn.js";
import { pinnedCatalogue, validateLocalSelection } from "./provider/catalogue.js";
import { runFixtureTurn } from "./provider/fixture.js";
import { SIGNED_OFF_ADAPTER } from "./provider/types.js";
import { scanWorkspace } from "./workspace/inventory.js";
import { executeWorkspaceCommand } from "./workspace/mutate.js";
import { discoverFiles, verifyExpectedArtifact } from "./workspace/discover.js";
import { placePlanInDirectory, previewWorkspaceFile } from "./workspace/plans.js";
import { reconcileLostReceipts, reconcileOrphanLocks } from "./git/index.js";
import { acquireProcessLock } from "./journal/lock.js";
import { WorkerJournal } from "./journal/sqlite.js";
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
  let lastInventoryAt = 0;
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
    reconcileOrphanLocks(journal);
    reconcileLostReceipts(journal);
    console.log(`worker start: epoch ${epoch}`);
    heartbeatTimer = setInterval(() => {
      if (stopping) return;
      void client
        .heartbeat({
          start: false,
          version: "0.0.0",
          capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
        })
        .then(applyHeartbeat)
        .catch((error: unknown) => {
          console.error(`heartbeat failed: ${error instanceof Error ? error.message : "unknown"}`);
        });
    }, 4000);

    await staleJournalInteractions(client, journal, epoch);
    await reconcile(client, journal, epoch);
    await flushOutbox(client, journal, epoch);
    await client.inventory(scanWorkspace(workspaceRoot, journal));
    await client.capabilities(pinnedCatalogue() as unknown as Record<string, unknown>);
    lastInventoryAt = Date.now();

    while (!stopping) {
      let idle = true;
      try {
        const heartbeat = await client.heartbeat({
          start: false,
          version: "0.0.0",
          capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
        });
        applyHeartbeat(heartbeat);
        const control = await client.control(controlCursor);
        controlCursor = Number(control.nextCursor ?? controlCursor);
        if (typeof control.nextPollIntervalMs === "number") {
          suggestedPollMs = control.nextPollIntervalMs;
        }
        rememberControl(control, cancelledTurns, acceptedAnswers, journal);
        await flushOutbox(client, journal, epoch);
        if (config.fixtureAdapter) {
          const liveControl = await client.control(controlCursor);
          controlCursor = Number(liveControl.nextCursor ?? controlCursor);
          rememberControl(liveControl, cancelledTurns, acceptedAnswers, journal);
        }
        if (Date.now() - lastInventoryAt >= 30000) {
          await client.inventory(scanWorkspace(workspaceRoot, journal));
          lastInventoryAt = Date.now();
        }
        const occupying = [...inFlight.values()].filter((item) => !item.waiting).length;
        const available = Math.max(0, (config.maxConcurrentSessions || 1) - occupying);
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
            const running = runCommand({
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
        if (inFlight.size > 0) idle = false;
        failures = 0;
      } catch (error) {
        failures += 1;
        console.error(`worker poll failed: ${error instanceof Error ? error.message : "unknown"}`);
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

    await Promise.allSettled([...inFlight.values()].map((item) => item.done));
    await flushOutbox(client, journal, epoch);
    journal.setInstallation(config.workerId, epoch, "stopped");
    console.log("worker stop: checkpoint persisted");
  } finally {
    clearInterval(controlTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    journal.close();
    releaseLock();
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
}): Promise<void> {
  const existing = options.journal.getDispatch(options.command.id);
  if (existing?.state === "succeeded" || existing?.state === "failed" || existing?.state === "rejected" || existing?.state === "cancelled" || existing?.state === "uncertain") {
    if (existing.receipt) {
      options.journal.enqueueEvent(existing.dispatchId, JSON.parse(existing.receipt) as unknown);
    }
    await options.client.reconcile(options.journal.completedReceipts(), options.epoch);
    await flushOutbox(options.client, options.journal, options.epoch);
    return;
  }
  if (existing?.state === "started") {
    const event = {
      eventId: existing.dispatchId,
      commandId: options.command.id,
      fencingGeneration: options.command.fencingGeneration,
      attempt: options.command.attempt,
      status: "failed",
      result: { text: null, error: "ambiguous_dispatch", terminal: "uncertain", retryable: false },
      receipt: { commandId: options.command.id, executed: true, reason: "ambiguous_dispatch" },
    };
    options.journal.finishDispatch(options.command.id, "uncertain", JSON.stringify(event));
    options.journal.enqueueEvent(existing.dispatchId, event);
    await flushOutbox(options.client, options.journal, options.epoch);
    return;
  }

  const dispatchId = randomUUID();
  const scope = typeof options.command.payload.folderId === "string" ? options.command.payload.folderId : "workspace";
  options.journal.startDispatch({
    commandId: options.command.id,
    dispatchId,
    attempt: options.command.attempt,
    fence: options.command.fencingGeneration,
    scope,
    state: "started",
    receipt: null,
  });
  await options.client.renew(options.command.id, options.command.fencingGeneration);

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
      const turn = await runFixtureTurn({
        commandId: options.command.id,
        turnId,
        text: typeof options.command.payload.text === "string" ? options.command.payload.text : "",
        agentDataDir: options.agentDataDir,
        delayMs,
        cancelled: () => options.cancelledTurns.has(turnId),
        workspaceRoot: options.workspaceRoot,
        mode: typeof options.command.payload.mode === "string" ? options.command.payload.mode : "agent",
        model: typeof options.command.payload.model === "string" ? options.command.payload.model : "fixture",
      });
      executed = { status: turn.status, result: turn.result, receipt: turn.receipt };
    } else if (options.grokAdapter === SIGNED_OFF_ADAPTER) {
      const turn = await runProductionTurn({
        commandId: options.command.id,
        turnId,
        payload: options.command.payload ?? {},
        workspaceRoot: options.workspaceRoot,
        agentDataDir: options.agentDataDir,
        journal: options.journal,
        cancelled: () => options.cancelledTurns.has(turnId),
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
  const event = {
    eventId: dispatchId,
    commandId: options.command.id,
    fencingGeneration: options.command.fencingGeneration,
    attempt: options.command.attempt,
    status: executed.status === "uncertain" ? "failed" : executed.status,
    result: executed.result,
    receipt: executed.receipt,
  };
  options.journal.finishDispatch(options.command.id, executed.status, JSON.stringify(event));
  options.journal.enqueueEvent(dispatchId, event);
  await flushOutbox(options.client, options.journal, options.epoch);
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
  const receipts = journal.completedReceipts();
  for (const batch of receiptBatches(receipts)) {
    await client.reconcile(batch, epoch);
  }
  await flushOutbox(client, journal, epoch);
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

function isNativeTurn(type: string): boolean {
  return type === "session.turn" || type === "workflow.prompt";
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
