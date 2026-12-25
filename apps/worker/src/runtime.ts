import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { loadWorkerConfig, loadWorkerEnv } from "./config/index.js";
import { ControlPlaneClient } from "./control-plane/client.js";
import { nextPollDelayMs } from "./control-plane/poll.js";
import { executeFixtureCommand } from "./execution/fixture.js";
import { runProductionTurn } from "./execution/turn.js";
import { pinnedCatalogue, validateLocalSelection } from "./provider/catalogue.js";
import { fixtureAdapterEnabled, runFixtureTurn } from "./provider/fixture.js";
import { SIGNED_OFF_ADAPTER } from "./provider/types.js";
import { scanWorkspace } from "./workspace/inventory.js";
import { executeWorkspaceCommand } from "./workspace/mutate.js";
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
        rememberControl(control, cancelledTurns);
      } catch {
        // the main loop records poll failures
      }
    })();
  }, Math.max(250, Math.min(1000, config.pollIntervalMs || 2500)));

  try {
    const started = await client.heartbeat({
      start: true,
      version: "0.0.0",
      capabilities: config.fixtureAdapter ? ["heartbeat", "inventory", "fixture"] : ["heartbeat", "inventory", "acp"],
    });
    epoch = Number(started.epoch ?? 1);
    journal.setInstallation(config.workerId, epoch, "started");
    applyHeartbeat(started);
    console.log(`worker start: epoch ${epoch}`);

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
        rememberControl(control, cancelledTurns);
        await flushOutbox(client, journal, epoch);
        if (config.fixtureAdapter || fixtureAdapterEnabled()) {
          const liveControl = await client.control(controlCursor);
          controlCursor = Number(liveControl.nextCursor ?? controlCursor);
          rememberControl(liveControl, cancelledTurns);
        }
        if (Date.now() - lastInventoryAt >= 30000) {
          await client.inventory(scanWorkspace(workspaceRoot, journal));
          lastInventoryAt = Date.now();
        }
        const claimed = await client.claim(epoch, Math.max(1, config.maxConcurrentSessions || 1));
        if (typeof claimed.nextPollIntervalMs === "number") {
          suggestedPollMs = claimed.nextPollIntervalMs;
        }
        const commands = Array.isArray(claimed.commands) ? (claimed.commands as ClaimedCommand[]) : [];
        if (commands.length > 0) {
          idle = false;
          await Promise.all(
            commands.map((command) =>
              runCommand({
                command,
                client,
                journal,
                epoch,
                workspaceRoot,
                agentDataDir: config.agentDataDir,
                fixtureAdapter: config.fixtureAdapter || fixtureAdapterEnabled(),
                grokAdapter: config.grokAdapter,
                cancelledTurns,
              }),
            ),
          );
        }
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

    await flushOutbox(client, journal, epoch);
    journal.setInstallation(config.workerId, epoch, "stopped");
    console.log("worker stop: checkpoint persisted");
  } finally {
    clearInterval(controlTimer);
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
  if (options.command.type === "session.turn") {
    const turnId = typeof options.command.payload.turnId === "string" ? options.command.payload.turnId : options.command.id;
    try {
      const liveControl = await options.client.control(0);
      rememberControl(liveControl, options.cancelledTurns);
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
          await options.client.renew(options.command.id, options.command.fencingGeneration);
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

async function reconcile(client: ControlPlaneClient, journal: WorkerJournal, epoch: number): Promise<void> {
  const receipts = journal.completedReceipts();
  if (receipts.length > 0) {
    await client.reconcile(receipts, epoch);
  }
  await flushOutbox(client, journal, epoch);
}

function rememberControl(control: Record<string, unknown>, cancelledTurns: Set<string>): void {
  const messages = Array.isArray(control.messages) ? control.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const item = message as { kind?: unknown; turnId?: unknown };
    if (item.kind === "cancel" && typeof item.turnId === "string") {
      cancelledTurns.add(item.turnId);
    }
  }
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
