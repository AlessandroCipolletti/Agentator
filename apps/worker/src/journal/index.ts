export function describeJournal(): string {
  return "SQLite journal and outbox in a private application-data directory.";
}

export { WorkerJournal } from "./sqlite.js";
export { acquireProcessLock } from "./lock.js";
