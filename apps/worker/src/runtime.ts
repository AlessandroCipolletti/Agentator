import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { loadWorkerConfig, loadWorkerEnv } from "./config/index.js";
import { ControlPlaneClient } from "./control-plane/client.js";
import { nextPollDelayMs } from "./control-plane/poll.js";
import { executeFixtureCommand } from "./execution/fixture.js";
import { scanWorkspace } from "./workspace/inventory.js";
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
      } catch {
        // the main loop records poll failures
      }
    })();
  }, Math.max(1000, config.pollIntervalMs || 2500));

  try {
    const started = await client.heartbeat({
      start: true,
      version: "0.0.0",
      capabilities: ["heartbeat", "inventory", "fixture"],
    });
    epoch = Number(started.epoch ?? 1);
    journal.setInstallation(config.workerId, epoch, "started");
    applyHeartbeat(started);
    console.log(`worker start: epoch ${epoch}`);

    await reconcile(client, journal, epoch);
    await flushOutbox(client, journal, epoch);
    await client.inventory(scanWorkspace(workspaceRoot, journal));
    lastInventoryAt = Date.now();

    while (!stopping) {
      let idle = true;
      try {
        const heartbeat = await client.heartbeat({
          start: false,
          version: "0.0.0",
          capabilities: ["heartbeat", "inventory", "fixture"],
        });
        applyHeartbeat(heartbeat);
        const control = await client.control(controlCursor);
        controlCursor = Number(control.nextCursor ?? controlCursor);
        if (typeof control.nextPollIntervalMs === "number") {
          suggestedPollMs = control.nextPollIntervalMs;
        }
        await flushOutbox(client, journal, epoch);
        if (Date.now() - lastInventoryAt >= 30000) {
          await client.inventory(scanWorkspace(workspaceRoot, journal));
          lastInventoryAt = Date.now();
        }
        const claimed = await client.claim(epoch, Math.max(1, config.maxConcurrentSessions || 1));
        if (typeof claimed.nextPollIntervalMs === "number") {
          suggestedPollMs = claimed.nextPollIntervalMs;
        }
        const commands = Array.isArray(claimed.commands) ? (claimed.commands as ClaimedCommand[]) : [];
        for (const command of commands) {
          idle = false;
          await runCommand({
            command,
            client,
            journal,
            epoch,
            workspaceRoot,
            agentDataDir: config.agentDataDir,
          });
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
}): Promise<void> {
  const existing = options.journal.getDispatch(options.command.id);
  if (existing?.state === "succeeded" || existing?.state === "failed" || existing?.state === "rejected") {
    if (existing.receipt) {
      options.journal.enqueueEvent(existing.dispatchId, JSON.parse(existing.receipt) as unknown);
    }
    await options.client.reconcile(options.journal.completedReceipts(), options.epoch);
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

  const executed = executeFixtureCommand({
    type: options.command.type,
    payload: options.command.payload ?? {},
    workspaceRoot: options.workspaceRoot,
    agentDataDir: options.agentDataDir,
    journal: options.journal,
    commandId: options.command.id,
  });
  if (executed.folders) {
    await options.client.inventory(executed.folders);
  }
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
