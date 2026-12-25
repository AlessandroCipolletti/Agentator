import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type JournalCommand = {
  commandId: string;
  dispatchId: string;
  attempt: number;
  fence: number;
  scope: string;
  state: string;
  receipt: string | null;
};

export class WorkerJournal {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(agentDataDir: string) {
    mkdirSync(agentDataDir, { recursive: true, mode: 0o700 });
    this.path = join(agentDataDir, "journal.sqlite");
    this.db = new DatabaseSync(this.path);
    chmodSync(this.path, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS installation (
        id TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        checkpoint TEXT
      );
      CREATE TABLE IF NOT EXISTS folder_mapping (
        stable_id TEXT PRIMARY KEY,
        relative_path TEXT NOT NULL,
        canonical_path TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_journal (
        command_id TEXT PRIMARY KEY,
        dispatch_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        fence INTEGER NOT NULL,
        scope TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        receipt TEXT
      );
      CREATE TABLE IF NOT EXISTS event_outbox (
        event_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lease_state (
        command_id TEXT PRIMARY KEY,
        fence INTEGER NOT NULL,
        expires_at TEXT
      );
    `);
    try {
      this.db.exec("ALTER TABLE dispatch_journal ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
    } catch {
      // column already present
    }
  }

  setInstallation(id: string, epoch: number, checkpoint: string): void {
    this.db.prepare(
      `INSERT INTO installation (id, epoch, checkpoint) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch, checkpoint = excluded.checkpoint`,
    ).run(id, epoch, checkpoint);
  }

  rememberFolder(stableId: string, relativePath: string, canonicalPath: string): void {
    this.db.prepare(
      `INSERT INTO folder_mapping (stable_id, relative_path, canonical_path) VALUES (?, ?, ?)
       ON CONFLICT(stable_id) DO UPDATE SET relative_path = excluded.relative_path, canonical_path = excluded.canonical_path`,
    ).run(stableId, relativePath, canonicalPath);
  }

  mappedPath(stableId: string): string | null {
    const row = this.db.prepare("SELECT canonical_path FROM folder_mapping WHERE stable_id = ?").get(stableId) as
      | { canonical_path: string }
      | undefined;
    return row?.canonical_path ?? null;
  }

  mappedRelative(stableId: string): string | null {
    const row = this.db.prepare("SELECT relative_path FROM folder_mapping WHERE stable_id = ?").get(stableId) as
      | { relative_path: string }
      | undefined;
    return row?.relative_path ?? null;
  }

  listMappings(): Array<{ stableId: string; relativePath: string; canonicalPath: string }> {
    const rows = this.db.prepare("SELECT stable_id, relative_path, canonical_path FROM folder_mapping").all() as Array<{
      stable_id: string;
      relative_path: string;
      canonical_path: string;
    }>;
    return rows.map((row) => ({
      stableId: row.stable_id,
      relativePath: row.relative_path,
      canonicalPath: row.canonical_path,
    }));
  }

  startDispatch(command: JournalCommand): void {
    this.db.prepare(
      `INSERT INTO dispatch_journal (command_id, dispatch_id, attempt, fence, scope, state, receipt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(command_id) DO UPDATE SET dispatch_id = excluded.dispatch_id, attempt = excluded.attempt,
         fence = excluded.fence, scope = excluded.scope, state = excluded.state, receipt = excluded.receipt`,
    ).run(command.commandId, command.dispatchId, command.attempt, command.fence, command.scope, command.state, command.receipt);
    this.db.prepare(
      `INSERT INTO lease_state (command_id, fence, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(command_id) DO UPDATE SET fence = excluded.fence, expires_at = excluded.expires_at`,
    ).run(command.commandId, command.fence, new Date(Date.now() + 30000).toISOString());
  }

  getDispatch(commandId: string): JournalCommand | null {
    const row = this.db.prepare("SELECT * FROM dispatch_journal WHERE command_id = ?").get(commandId) as
      | {
          command_id: string;
          dispatch_id: string;
          attempt: number;
          fence: number;
          scope: string;
          state: string;
          receipt: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      commandId: row.command_id,
      dispatchId: row.dispatch_id,
      attempt: row.attempt,
      fence: row.fence,
      scope: row.scope ?? "",
      state: row.state,
      receipt: row.receipt,
    };
  }

  completedReceipts(): Array<Record<string, unknown>> {
    const rows = this.db.prepare(
      "SELECT command_id, receipt FROM dispatch_journal WHERE state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'uncertain') AND receipt IS NOT NULL",
    ).all() as Array<{ command_id: string; receipt: string }>;
    return rows.map((row) => ({
      commandId: row.command_id,
      event: JSON.parse(row.receipt) as unknown,
    }));
  }

  finishDispatch(commandId: string, state: string, receipt: string): void {
    this.db.prepare("UPDATE dispatch_journal SET state = ?, receipt = ? WHERE command_id = ?").run(state, receipt, commandId);
  }

  enqueueEvent(eventId: string, payload: unknown): void {
    this.db.prepare(
      `INSERT INTO event_outbox (event_id, payload) VALUES (?, ?)
       ON CONFLICT(event_id) DO NOTHING`,
    ).run(eventId, JSON.stringify(payload));
  }

  pendingEvents(): Array<{ eventId: string; payload: unknown }> {
    const rows = this.db.prepare("SELECT event_id, payload FROM event_outbox").all() as Array<{
      event_id: string;
      payload: string;
    }>;
    return rows.map((row) => ({ eventId: row.event_id, payload: JSON.parse(row.payload) as unknown }));
  }

  ackEvent(eventId: string): void {
    this.db.prepare("DELETE FROM event_outbox WHERE event_id = ?").run(eventId);
  }

  close(): void {
    this.db.close();
  }
}
