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
      CREATE TABLE IF NOT EXISTS native_sessions (
        app_session_id TEXT PRIMARY KEY,
        native_session_id TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        auth_identity_ref TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatch_native (
        dispatch_id TEXT PRIMARY KEY,
        native_session_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_interactions (
        native_request_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        method TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    for (const statement of [
      "ALTER TABLE pending_interactions ADD COLUMN app_session_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE pending_interactions ADD COLUMN native_session_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE pending_interactions ADD COLUMN command_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE pending_interactions ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE pending_interactions ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE pending_interactions ADD COLUMN schema_json TEXT NOT NULL DEFAULT '{}'",
      "ALTER TABLE pending_interactions ADD COLUMN state TEXT NOT NULL DEFAULT 'pending'",
      "ALTER TABLE pending_interactions ADD COLUMN fencing_generation INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE pending_interactions ADD COLUMN delivery_receipt TEXT NOT NULL DEFAULT ''",
    ]) {
      try {
        this.db.exec(statement);
      } catch {
        // column already present
      }
    }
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

  getDispatchByDispatchId(dispatchId: string): JournalCommand | null {
    const row = this.db.prepare("SELECT * FROM dispatch_journal WHERE dispatch_id = ?").get(dispatchId) as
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

  rememberNativeSession(ref: {
    appSessionId: string;
    nativeSessionId: string;
    adapterVersion: string;
    authIdentityRef: string;
  }): void {
    this.db.prepare(
      `INSERT INTO native_sessions (app_session_id, native_session_id, adapter_version, auth_identity_ref, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(app_session_id) DO UPDATE SET native_session_id = excluded.native_session_id,
         adapter_version = excluded.adapter_version, auth_identity_ref = excluded.auth_identity_ref,
         updated_at = excluded.updated_at`,
    ).run(ref.appSessionId, ref.nativeSessionId, ref.adapterVersion, ref.authIdentityRef, new Date().toISOString());
  }

  nativeSession(appSessionId: string): {
    nativeSessionId: string;
    adapterVersion: string;
    authIdentityRef: string;
  } | null {
    const row = this.db.prepare("SELECT * FROM native_sessions WHERE app_session_id = ?").get(appSessionId) as
      | { native_session_id: string; adapter_version: string; auth_identity_ref: string }
      | undefined;
    if (!row) return null;
    return {
      nativeSessionId: row.native_session_id,
      adapterVersion: row.adapter_version,
      authIdentityRef: row.auth_identity_ref,
    };
  }

  rememberDispatchNative(dispatchId: string, nativeSessionId: string): void {
    this.db.prepare(
      `INSERT INTO dispatch_native (dispatch_id, native_session_id) VALUES (?, ?)
       ON CONFLICT(dispatch_id) DO UPDATE SET native_session_id = excluded.native_session_id`,
    ).run(dispatchId, nativeSessionId);
  }

  dispatchNative(dispatchId: string): string | null {
    const row = this.db.prepare("SELECT native_session_id FROM dispatch_native WHERE dispatch_id = ?").get(dispatchId) as
      | { native_session_id: string }
      | undefined;
    return row?.native_session_id ?? null;
  }

  rememberInteraction(input: {
    nativeRequestId: string;
    kind: string;
    method: string;
    appSessionId?: string;
    nativeSessionId?: string;
    commandId?: string;
    epoch?: number;
    attempt?: number;
    fencingGeneration?: number;
    schema?: unknown;
  }): void {
    const key = interactionJournalKey(input.nativeSessionId ?? "", input.nativeRequestId);
    this.db.prepare(
      `INSERT INTO pending_interactions
        (native_request_id, kind, method, created_at, app_session_id, native_session_id, command_id, epoch, attempt, fencing_generation, schema_json, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
       ON CONFLICT(native_request_id) DO UPDATE SET
         kind = excluded.kind,
         method = excluded.method,
         app_session_id = excluded.app_session_id,
         native_session_id = excluded.native_session_id,
         command_id = excluded.command_id,
         epoch = excluded.epoch,
         attempt = excluded.attempt,
         fencing_generation = excluded.fencing_generation,
         schema_json = excluded.schema_json,
         state = 'pending'`,
    ).run(
      key,
      input.kind,
      input.method,
      new Date().toISOString(),
      input.appSessionId ?? "",
      input.nativeSessionId ?? "",
      input.commandId ?? "",
      input.epoch ?? 0,
      input.attempt ?? 0,
      input.fencingGeneration ?? 0,
      JSON.stringify(input.schema ?? {}),
    );
  }

  pendingInteractions(): Array<{
    nativeRequestId: string;
    kind: string;
    method: string;
    appSessionId: string;
    nativeSessionId: string;
    commandId: string;
    epoch: number;
    attempt: number;
    fencingGeneration: number;
    schema: Record<string, unknown>;
    state: string;
  }> {
    const rows = this.db.prepare(
      "SELECT * FROM pending_interactions WHERE state IN ('pending', 'answered', 'delivering')",
    ).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      nativeRequestId: String(row.native_request_id ?? ""),
      kind: String(row.kind ?? ""),
      method: String(row.method ?? ""),
      appSessionId: String(row.app_session_id ?? ""),
      nativeSessionId: String(row.native_session_id ?? ""),
      commandId: String(row.command_id ?? ""),
      epoch: Number(row.epoch ?? 0),
      attempt: Number(row.attempt ?? 0),
      fencingGeneration: Number(row.fencing_generation ?? 0),
      schema: parseJsonObject(row.schema_json),
      state: String(row.state ?? "pending"),
    }));
  }

  markInteractionState(nativeSessionId: string, nativeRequestId: string, state: string, receipt = ""): void {
    this.db.prepare("UPDATE pending_interactions SET state = ?, delivery_receipt = ? WHERE native_request_id = ?").run(
      state,
      receipt,
      interactionJournalKey(nativeSessionId, nativeRequestId),
    );
  }

  close(): void {
    this.db.close();
  }
}

function interactionJournalKey(nativeSessionId: string, nativeRequestId: string): string {
  return `${nativeSessionId}:${nativeRequestId}`;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value === "") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
