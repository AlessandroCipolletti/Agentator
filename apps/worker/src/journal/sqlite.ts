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
  nativeId?: string | null;
  startMarker?: string | null;
  sessionId?: string | null;
  classification?: string | null;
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
      CREATE TABLE IF NOT EXISTS repo_locks (
        identity TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        epoch INTEGER NOT NULL,
        state TEXT NOT NULL,
        baseline_json TEXT,
        acquired_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_baselines (
        command_id TEXT NOT NULL,
        identity TEXT NOT NULL,
        baseline_json TEXT NOT NULL,
        PRIMARY KEY (command_id, identity)
      );
      CREATE TABLE IF NOT EXISTS git_receipts (
        command_id TEXT NOT NULL,
        identity TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (command_id, identity)
      );
      CREATE TABLE IF NOT EXISTS dirty_approvals (
        session_id TEXT PRIMARY KEY,
        approved_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credential_hints (
        alias TEXT PRIMARY KEY,
        health TEXT NOT NULL,
        remaining_quota_status TEXT NOT NULL,
        usage_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS budget_hints (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        budget_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachment_receipts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        attachment_id TEXT NOT NULL,
        hash TEXT,
        size INTEGER,
        staging_path TEXT,
        status TEXT NOT NULL,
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
    for (const statement of [
      "ALTER TABLE dispatch_journal ADD COLUMN native_id TEXT",
      "ALTER TABLE dispatch_journal ADD COLUMN start_marker TEXT",
      "ALTER TABLE dispatch_journal ADD COLUMN session_id TEXT",
      "ALTER TABLE dispatch_journal ADD COLUMN classification TEXT",
      "ALTER TABLE dispatch_journal ADD COLUMN created_at TEXT",
      "ALTER TABLE git_receipts ADD COLUMN acked INTEGER NOT NULL DEFAULT 0",
    ]) {
      try {
        this.db.exec(statement);
      } catch {
        // column already present
      }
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
      `INSERT INTO dispatch_journal (command_id, dispatch_id, attempt, fence, scope, state, receipt, native_id, start_marker, session_id, classification, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(command_id) DO UPDATE SET dispatch_id = excluded.dispatch_id, attempt = excluded.attempt,
         fence = excluded.fence, scope = excluded.scope, state = excluded.state, receipt = excluded.receipt,
         native_id = COALESCE(excluded.native_id, dispatch_journal.native_id),
         start_marker = COALESCE(excluded.start_marker, dispatch_journal.start_marker),
         session_id = COALESCE(excluded.session_id, dispatch_journal.session_id),
         classification = COALESCE(excluded.classification, dispatch_journal.classification),
         created_at = COALESCE(dispatch_journal.created_at, excluded.created_at)`,
    ).run(
      command.commandId,
      command.dispatchId,
      command.attempt,
      command.fence,
      command.scope,
      command.state,
      command.receipt,
      command.nativeId ?? null,
      command.startMarker ?? null,
      command.sessionId ?? null,
      command.classification ?? null,
      new Date().toISOString(),
    );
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
          native_id?: string | null;
          start_marker?: string | null;
          session_id?: string | null;
          classification?: string | null;
        }
      | undefined;
    if (!row) return null;
    return this.asJournalCommand(row);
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
          native_id?: string | null;
          start_marker?: string | null;
          session_id?: string | null;
          classification?: string | null;
        }
      | undefined;
    if (!row) return null;
    return this.asJournalCommand(row);
  }

  openDispatches(): JournalCommand[] {
    const rows = this.db.prepare(
      "SELECT * FROM dispatch_journal WHERE state IN ('intent', 'started', 'dispatched')",
    ).all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.asJournalCommand(row));
  }

  markDispatchState(commandId: string, state: string, extras: { nativeId?: string; classification?: string; startMarker?: string } = {}): void {
    this.db.prepare(
      `UPDATE dispatch_journal
       SET state = ?, native_id = COALESCE(?, native_id), classification = COALESCE(?, classification),
           start_marker = COALESCE(?, start_marker)
       WHERE command_id = ?`,
    ).run(state, extras.nativeId ?? null, extras.classification ?? null, extras.startMarker ?? null, commandId);
  }

  completedReceipts(): Array<Record<string, unknown>> {
    const rows = this.db.prepare(
      "SELECT command_id, dispatch_id, receipt FROM dispatch_journal WHERE state IN ('succeeded', 'failed', 'rejected', 'cancelled', 'uncertain') AND receipt IS NOT NULL",
    ).all() as Array<{ command_id: string; dispatch_id: string; receipt: string }>;
    return rows.map((row) => ({
      commandId: row.command_id,
      dispatchId: row.dispatch_id,
      classification: "known_complete",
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

  forgetNativeSession(appSessionId: string): void {
    this.db.prepare("DELETE FROM native_sessions WHERE app_session_id = ?").run(appSessionId);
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
    const key = interactionJournalKey(input.commandId ?? "", input.nativeSessionId ?? "", input.nativeRequestId);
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
      nativeRequestId: rawNativeRequestId(
        String(row.native_request_id ?? ""),
        String(row.command_id ?? ""),
        String(row.native_session_id ?? ""),
      ),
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

  interactionIsStale(commandId: string, nativeSessionId: string, nativeRequestId: string): boolean {
    const keys = [
      interactionJournalKey(commandId, nativeSessionId, nativeRequestId),
      interactionJournalKey("", nativeSessionId, nativeRequestId),
    ];
    for (const key of keys) {
      const row = this.db.prepare("SELECT state FROM pending_interactions WHERE native_request_id = ?").get(key) as
        | { state?: string }
        | undefined;
      if (row?.state === "stale") return true;
    }
    return false;
  }

  markInteractionState(nativeSessionId: string, nativeRequestId: string, state: string, receipt = "", commandId = ""): void {
    this.db.prepare("UPDATE pending_interactions SET state = ?, delivery_receipt = ? WHERE native_request_id = ?").run(
      state,
      receipt,
      interactionJournalKey(commandId, nativeSessionId, nativeRequestId),
    );
    if (commandId !== "") {
      this.db.prepare("UPDATE pending_interactions SET state = ?, delivery_receipt = ? WHERE native_request_id = ?").run(
        state,
        receipt,
        `${nativeSessionId}:${nativeRequestId}`,
      );
    }
  }

  tryInsertRepoLock(input: {
    identity: string;
    sessionId: string;
    commandId: string;
    turnId: string;
    pid: number;
    epoch: number;
  }): boolean {
    const existing = this.getRepoLock(input.identity);
    if (existing && existing.commandId !== input.commandId) return false;
    this.db.prepare(
      `INSERT INTO repo_locks (identity, session_id, command_id, turn_id, pid, epoch, state, baseline_json, acquired_at)
       VALUES (?, ?, ?, ?, ?, ?, 'held', NULL, ?)
       ON CONFLICT(identity) DO UPDATE SET
         session_id = excluded.session_id,
         command_id = excluded.command_id,
         turn_id = excluded.turn_id,
         pid = excluded.pid,
         epoch = excluded.epoch,
         state = 'held',
         acquired_at = excluded.acquired_at
       WHERE repo_locks.command_id = excluded.command_id`,
    ).run(input.identity, input.sessionId, input.commandId, input.turnId, input.pid, input.epoch, new Date().toISOString());
    const stored = this.getRepoLock(input.identity);
    return stored?.commandId === input.commandId;
  }

  getRepoLock(identity: string): {
    identity: string;
    sessionId: string;
    commandId: string;
    turnId: string;
    pid: number;
    epoch: number;
    state: string;
  } | null {
    const row = this.db.prepare("SELECT * FROM repo_locks WHERE identity = ?").get(identity) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      identity: String(row.identity ?? ""),
      sessionId: String(row.session_id ?? ""),
      commandId: String(row.command_id ?? ""),
      turnId: String(row.turn_id ?? ""),
      pid: Number(row.pid ?? 0),
      epoch: Number(row.epoch ?? 0),
      state: String(row.state ?? "held"),
    };
  }

  listRepoLocks(): Array<{
    identity: string;
    sessionId: string;
    commandId: string;
    turnId: string;
    pid: number;
    epoch: number;
    state: string;
  }> {
    const rows = this.db.prepare("SELECT * FROM repo_locks").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      identity: String(row.identity ?? ""),
      sessionId: String(row.session_id ?? ""),
      commandId: String(row.command_id ?? ""),
      turnId: String(row.turn_id ?? ""),
      pid: Number(row.pid ?? 0),
      epoch: Number(row.epoch ?? 0),
      state: String(row.state ?? "held"),
    }));
  }

  releaseRepoLock(identity: string): void {
    this.db.prepare("DELETE FROM repo_locks WHERE identity = ?").run(identity);
  }

  releaseRepoLocks(commandId: string): void {
    this.db.prepare("DELETE FROM repo_locks WHERE command_id = ?").run(commandId);
  }

  markRepoLockOrphan(identity: string): void {
    this.db.prepare("UPDATE repo_locks SET state = 'orphan' WHERE identity = ?").run(identity);
  }

  rememberGitBaseline(commandId: string, baseline: { identity: string } & Record<string, unknown>): void {
    this.db.prepare(
      `INSERT INTO git_baselines (command_id, identity, baseline_json) VALUES (?, ?, ?)
       ON CONFLICT(command_id, identity) DO UPDATE SET baseline_json = excluded.baseline_json`,
    ).run(commandId, baseline.identity, JSON.stringify(baseline));
    this.db.prepare("UPDATE repo_locks SET baseline_json = ? WHERE command_id = ? AND identity = ?").run(
      JSON.stringify(baseline),
      commandId,
      baseline.identity,
    );
  }

  listGitBaselines(): Array<{ commandId: string; identity: string; baseline: Record<string, unknown> }> {
    const rows = this.db.prepare("SELECT command_id, identity, baseline_json FROM git_baselines").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      commandId: String(row.command_id ?? ""),
      identity: String(row.identity ?? ""),
      baseline: parseJsonObject(row.baseline_json),
    }));
  }

  getGitBaseline(commandId: string, identity: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT baseline_json FROM git_baselines WHERE command_id = ? AND identity = ?").get(commandId, identity) as
      | { baseline_json: string }
      | undefined;
    return row ? parseJsonObject(row.baseline_json) : null;
  }

  rememberGitReceipt(receipt: { commandId: string; identity: string } & Record<string, unknown>): void {
    this.db.prepare(
      `INSERT INTO git_receipts (command_id, identity, receipt_json, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(command_id, identity) DO UPDATE SET receipt_json = excluded.receipt_json`,
    ).run(receipt.commandId, receipt.identity, JSON.stringify(receipt), new Date().toISOString());
  }

  listGitReceipts(): Array<{ commandId: string; identity: string; receipt: Record<string, unknown>; acked: boolean }> {
    const rows = this.db.prepare("SELECT command_id, identity, receipt_json, acked FROM git_receipts").all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      commandId: String(row.command_id ?? ""),
      identity: String(row.identity ?? ""),
      receipt: parseJsonObject(row.receipt_json),
      acked: Number(row.acked ?? 0) === 1,
    }));
  }

  markGitReceiptAcked(commandId: string): void {
    this.db.prepare("UPDATE git_receipts SET acked = 1 WHERE command_id = ?").run(commandId);
  }

  getGitReceipt(commandId: string, identity: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT receipt_json FROM git_receipts WHERE command_id = ? AND identity = ?").get(commandId, identity) as
      | { receipt_json: string }
      | undefined;
    if (!row) return null;
    return parseJsonObject(row.receipt_json);
  }

  approveDirtyBaseline(sessionId: string): void {
    this.db.prepare(
      `INSERT INTO dirty_approvals (session_id, approved_at) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET approved_at = excluded.approved_at`,
    ).run(sessionId, new Date().toISOString());
  }

  dirtyBaselineApproved(sessionId: string): boolean {
    const row = this.db.prepare("SELECT session_id FROM dirty_approvals WHERE session_id = ?").get(sessionId) as
      | { session_id: string }
      | undefined;
    return Boolean(row);
  }

  rememberCredentialHint(alias: string, health: string, remainingQuotaStatus: string, usage: unknown): void {
    this.db.prepare(
      `INSERT INTO credential_hints (alias, health, remaining_quota_status, usage_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(alias) DO UPDATE SET health = excluded.health, remaining_quota_status = excluded.remaining_quota_status,
         usage_json = excluded.usage_json, updated_at = excluded.updated_at`,
    ).run(alias, health, remainingQuotaStatus, usage === undefined ? null : JSON.stringify(usage), new Date().toISOString());
  }

  rememberBudget(budget: unknown): void {
    if (!budget || typeof budget !== "object") return;
    this.db.prepare(
      `INSERT INTO budget_hints (id, budget_json, updated_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET budget_json = excluded.budget_json, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(budget), new Date().toISOString());
  }

  sessionDispatchStats(sessionId: string): { turnCount: number; ageSeconds: number } {
    if (sessionId === "") return { turnCount: 0, ageSeconds: 0 };
    const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM dispatch_journal WHERE session_id = ?").get(sessionId) as { n?: number } | undefined;
    const firstRow = this.db.prepare(
      "SELECT MIN(created_at) AS first_at FROM dispatch_journal WHERE session_id = ? AND created_at IS NOT NULL",
    ).get(sessionId) as { first_at?: string | null } | undefined;
    const firstAt = typeof firstRow?.first_at === "string" ? Date.parse(firstRow.first_at) : Number.NaN;
    return {
      turnCount: Number(countRow?.n ?? 0),
      ageSeconds: Number.isFinite(firstAt) ? Math.max(0, Math.floor((Date.now() - firstAt) / 1000)) : 0,
    };
  }

  loadBudget(): {
    maxTurns: number | null;
    timeCapSeconds: number | null;
    maxParallelSessions: number;
    hardDollarCap: number | null;
    requirePreciseDollarCap: boolean;
    billedClass: string;
  } | null {
    const row = this.db.prepare("SELECT budget_json FROM budget_hints WHERE id = 1").get() as { budget_json?: string } | undefined;
    if (!row?.budget_json) return null;
    try {
      const parsed = JSON.parse(row.budget_json) as Record<string, unknown>;
      return {
        maxTurns: typeof parsed.maxTurns === "number" ? parsed.maxTurns : null,
        timeCapSeconds: typeof parsed.timeCapSeconds === "number" ? parsed.timeCapSeconds : null,
        maxParallelSessions: typeof parsed.maxParallelSessions === "number" ? parsed.maxParallelSessions : 3,
        hardDollarCap: typeof parsed.hardDollarCap === "number" ? parsed.hardDollarCap : null,
        requirePreciseDollarCap: parsed.requirePreciseDollarCap === true,
        billedClass: parsed.billedClass === "zero" || parsed.billedClass === "reported" || parsed.billedClass === "pending"
          ? parsed.billedClass
          : "unknown",
      };
    } catch {
      return null;
    }
  }

  recordAttachmentReceipt(receipt: {
    id: string;
    kind: string;
    attachmentId: string;
    hash?: string | null;
    size?: number | null;
    stagingPath?: string | null;
    status: string;
  }): void {
    this.db.prepare(
      `INSERT INTO attachment_receipts (id, kind, attachment_id, hash, size, staging_path, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      receipt.id,
      receipt.kind,
      receipt.attachmentId,
      receipt.hash ?? null,
      receipt.size ?? null,
      receipt.stagingPath ?? null,
      receipt.status,
      new Date().toISOString(),
    );
  }

  activeStagingPaths(): string[] {
    const rows = this.db.prepare(
      `SELECT attachment_id, staging_path, status, created_at
       FROM attachment_receipts
       WHERE staging_path IS NOT NULL
       ORDER BY created_at ASC`,
    ).all() as Array<{ attachment_id: string; staging_path: string; status: string }>;
    const latest = new Map<string, { path: string; status: string }>();
    for (const row of rows) {
      latest.set(row.attachment_id, { path: row.staging_path, status: row.status });
    }
    return [...latest.values()]
      .filter((item) => item.status === "staged" && item.path)
      .map((item) => item.path);
  }

  close(): void {
    this.db.close();
  }

  private asJournalCommand(row: Record<string, unknown> | {
    command_id: string;
    dispatch_id: string;
    attempt: number;
    fence: number;
    scope: string;
    state: string;
    receipt: string | null;
    native_id?: string | null;
    start_marker?: string | null;
    session_id?: string | null;
    classification?: string | null;
  }): JournalCommand {
    return {
      commandId: String(row.command_id ?? ""),
      dispatchId: String(row.dispatch_id ?? ""),
      attempt: Number(row.attempt ?? 0),
      fence: Number(row.fence ?? 0),
      scope: String(row.scope ?? ""),
      state: String(row.state ?? ""),
      receipt: typeof row.receipt === "string" ? row.receipt : null,
      nativeId: typeof row.native_id === "string" ? row.native_id : null,
      startMarker: typeof row.start_marker === "string" ? row.start_marker : null,
      sessionId: typeof row.session_id === "string" ? row.session_id : null,
      classification: typeof row.classification === "string" ? row.classification : null,
    };
  }
}

function interactionJournalKey(commandId: string, nativeSessionId: string, nativeRequestId: string): string {
  return commandId === "" ? `${nativeSessionId}:${nativeRequestId}` : `${commandId}|${nativeSessionId}|${nativeRequestId}`;
}

function rawNativeRequestId(stored: string, commandId: string, nativeSessionId: string): string {
  const scoped = commandId !== "" && nativeSessionId !== "" ? `${commandId}|${nativeSessionId}|` : "";
  if (scoped !== "" && stored.startsWith(scoped)) return stored.slice(scoped.length);
  if (nativeSessionId !== "" && stored.startsWith(`${nativeSessionId}:`)) return stored.slice(nativeSessionId.length + 1);
  return stored;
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
