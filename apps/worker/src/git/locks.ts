import type { WorkerJournal } from "../journal/sqlite.js";
import { porcelainStatus } from "./baseline.js";
import { pidAlive } from "./exec.js";

export type RepoLockRequest = {
  identities: string[];
  sessionId: string;
  commandId: string;
  turnId: string;
  epoch: number;
};

const held = new Map<string, string>();

export function sortedIdentities(identities: string[]): string[] {
  return [...new Set(identities.filter((item) => item !== ""))].sort((left, right) => left.localeCompare(right));
}

export async function acquireRepoLocks(
  journal: WorkerJournal,
  request: RepoLockRequest,
  cancelled: () => boolean,
  onWait?: (waiting: boolean) => void,
): Promise<string[]> {
  const identities = sortedIdentities(request.identities);
  if (identities.length === 0) return [];
  while (!cancelled()) {
    const acquired = tryAcquireAll(journal, identities, request);
    if (acquired) {
      onWait?.(false);
      return identities;
    }
    onWait?.(true);
    await sleep(150);
  }
  onWait?.(false);
  throw new Error("cancelled");
}

export function releaseRepoLocks(journal: WorkerJournal, commandId: string): void {
  for (const [identity, holder] of held) {
    if (holder === commandId) held.delete(identity);
  }
  journal.releaseRepoLocks(commandId);
}

export function reconcileOrphanLocks(journal: WorkerJournal): { released: string[]; kept: string[] } {
  const released: string[] = [];
  const kept: string[] = [];
  for (const lock of journal.listRepoLocks()) {
    if (lock.pid === process.pid && held.get(lock.identity) === lock.commandId) {
      kept.push(lock.identity);
      continue;
    }
    if (pidAlive(lock.pid) && lock.pid !== process.pid) {
      kept.push(lock.identity);
      continue;
    }
    const dispatch = journal.getDispatch(lock.commandId);
    const inFlight = dispatch?.state === "started" || dispatch?.state === "intent" || dispatch?.state === "dispatched";
    const dirtyInFlight = inFlight && baselineStillDirty(journal, lock.identity, lock.commandId);
    const unackedReceipt = journal.listGitReceipts().some((item) => item.commandId === lock.commandId && item.identity === lock.identity && !item.acked);
    if (dirtyInFlight || unackedReceipt) {
      journal.markRepoLockOrphan(lock.identity);
      kept.push(lock.identity);
      continue;
    }
    journal.releaseRepoLock(lock.identity);
    held.delete(lock.identity);
    released.push(lock.identity);
  }
  return { released, kept };
}

function tryAcquireAll(journal: WorkerJournal, identities: string[], request: RepoLockRequest): boolean {
  const taken: string[] = [];
  for (const identity of identities) {
    const memoryHolder = held.get(identity);
    if (memoryHolder && memoryHolder !== request.commandId) {
      rollback(journal, taken, request.commandId);
      return false;
    }
    const existing = journal.getRepoLock(identity);
    if (existing && existing.commandId !== request.commandId) {
      if (pidAlive(existing.pid) || existing.state === "orphan") {
        rollback(journal, taken, request.commandId);
        return false;
      }
      journal.releaseRepoLock(identity);
    }
    if (!journal.tryInsertRepoLock({
      identity,
      sessionId: request.sessionId,
      commandId: request.commandId,
      turnId: request.turnId,
      pid: process.pid,
      epoch: request.epoch,
    })) {
      rollback(journal, taken, request.commandId);
      return false;
    }
    held.set(identity, request.commandId);
    taken.push(identity);
  }
  return true;
}

function rollback(journal: WorkerJournal, identities: string[], commandId: string): void {
  for (const identity of identities) {
    if (held.get(identity) === commandId) held.delete(identity);
    journal.releaseRepoLock(identity);
  }
}

export function commandHasUnackedLocalEdits(journal: WorkerJournal, commandId: string): boolean {
  const acked = journal.listGitReceipts().some((item) => item.commandId === commandId && item.acked);
  if (acked) return false;
  return journal.listRepoLocks().some((lock) => lock.commandId === commandId && baselineStillDirty(journal, lock.identity, commandId));
}

function baselineStillDirty(journal: WorkerJournal, identity: string, commandId: string): boolean {
  const baseline = journal.getGitBaseline(commandId, identity);
  const workTree = typeof baseline?.workTree === "string" ? baseline.workTree : "";
  if (workTree === "") return false;
  try {
    const porcelain = porcelainStatus(workTree);
    const previous = typeof baseline?.statusSummary === "string" ? baseline.statusSummary : "clean";
    const previousPorcelain = previous === "clean" ? "" : previous;
    return porcelain !== "" && porcelain !== previousPorcelain;
  } catch {
    return true;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
