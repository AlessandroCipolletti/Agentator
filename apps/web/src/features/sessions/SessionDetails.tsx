import type { RefObject } from "react";
import { Link } from "react-router-dom";
import { SessionDetailsFrame } from "./SessionDetailsFrame";
import type {
  CredentialProfile,
  ProjectRecord,
  SessionRecord,
  WorkflowRunRecord,
  WorkspaceData,
} from "@agentator/contracts";
import {
  answerWorkflowRun,
  approveDirtyBaseline,
  cancelWorkflowRun,
  insertPausedWorkflowRun,
  pauseWorkflowRun,
  rehydrateSession,
  resumeWorkflowRun,
} from "../../api/client";
import { formatDateTime } from "../../formatDate";

type PlanPreview = {
  path: string;
  size?: number;
  hash?: string;
  rootId?: string;
  content?: string;
  truncated?: boolean;
  error?: string;
  loading?: boolean;
} | null;

export function SessionDetails({
  session,
  project,
  workspace,
  reachability,
  title,
  profiles,
  canChangeProfile,
  canRebind,
  canArchive,
  running,
  confirmArchive,
  lifecycle,
  showRunning,
  showWaiting,
  showQueued,
  waiting,
  runDetail,
  sequencePage,
  sequencePageSize,
  planPreview,
  insertDraft,
  onTitle,
  onConfirmArchive,
  onSave,
  onRecover,
  onSession,
  onError,
  onReload,
  onOpenPlan,
  onClosePlan,
  onSequencePage,
  onInsertDraft,
  requestError,
  onClose,
  anchorRef,
}: {
  session: SessionRecord;
  project: ProjectRecord | null;
  workspace: WorkspaceData | null;
  reachability: string;
  title: string;
  profiles: CredentialProfile[];
  canChangeProfile: boolean;
  canRebind: boolean;
  canArchive: boolean;
  running: boolean;
  confirmArchive: boolean;
  lifecycle: { completed: number; queued: number; promptCount: string } | null;
  showRunning: boolean;
  showWaiting: boolean;
  showQueued: boolean;
  waiting: boolean;
  runDetail: WorkflowRunRecord | null;
  sequencePage: number;
  sequencePageSize: number;
  planPreview: PlanPreview;
  insertDraft: string;
  onTitle: (value: string) => void;
  onConfirmArchive: (value: boolean) => void;
  onSave: (extra?: Record<string, unknown>) => void;
  onRecover: (action: string) => void;
  onSession: (session: SessionRecord) => void;
  onError: (message: string | null) => void;
  onReload: () => Promise<void>;
  onOpenPlan: (next: { path: string; size?: number; hash?: string; rootId?: string }) => void;
  onClosePlan: () => void;
  onSequencePage: (page: number) => void;
  onInsertDraft: (value: string) => void;
  requestError: (caught: unknown, fallback: string) => string;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
}) {
  const snapshot = session.scopeSnapshot;
  const primaryRoot = snapshot?.roots.find((root) => root.folderId === snapshot.primaryRootId);

  return (
    <SessionDetailsFrame subtitle={session.title} onClose={onClose} anchorRef={anchorRef}>
      <div className="lifecycle">
        <section className="session-details-section">
          <h3>Session</h3>
          <label>
            Title
            <input value={title} onChange={(event) => onTitle(event.target.value)} />
          </label>
          <dl className="session-details-grid">
            <div>
              <dt>State</dt>
              <dd>{session.state}</dd>
            </div>
            <div>
              <dt>Worker status</dt>
              <dd>
                <strong>{reachability}</strong>
              </dd>
            </div>
            <div>
              <dt>Last heartbeat</dt>
              <dd>{formatDateTime(workspace?.worker?.lastHeartbeatAt)}</dd>
            </div>
            <div>
              <dt>Project</dt>
              <dd>
                {session.projectId ? <Link to={`/project/${session.projectId}`}>{project?.name ?? session.projectId}</Link> : "global"}
              </dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDateTime(session.createdAt)}</dd>
            </div>
            <div>
              <dt>Last activity</dt>
              <dd>{formatDateTime(session.lastActivityAt)}</dd>
            </div>
            <div>
              <dt>Active model</dt>
              <dd>{session.currentModel ?? session.model ?? "grok-4.7"}</dd>
            </div>
            <div>
              <dt>Current mode</dt>
              <dd>{session.mode === "plan" ? "plan" : "agent"}</dd>
            </div>
            <div>
              <dt>Credential profile</dt>
              <dd>{session.profileAlias ?? "cached-login"}</dd>
            </div>
            <div>
              <dt>Completed / queued</dt>
              <dd>
                {lifecycle?.completed ?? 0} / {lifecycle?.queued ?? 0}
              </dd>
            </div>
            <div>
              <dt>Prompt count</dt>
              <dd>{session.promptCountKnown === false ? "unknown" : (lifecycle?.promptCount ?? "unknown")}</dd>
            </div>
            <div>
              <dt>Current prompt</dt>
              <dd>{session.currentPromptTitle ?? "none"}</dd>
            </div>
            <div>
              <dt>Current phase</dt>
              <dd>{session.currentPhase ?? session.state}</dd>
            </div>
            <div>
              <dt>Elapsed</dt>
              <dd>{session.elapsedMs == null ? "n/a" : `${session.elapsedMs} ms`}</dd>
            </div>
            <div>
              <dt>Blocked reason</dt>
              <dd>{session.blockedReason ?? (reachability !== "online" ? "worker offline" : "none")}</dd>
            </div>
          </dl>
          {canChangeProfile ? (
            <label>
              Change profile at this safe boundary
              <select
                value={session.profileAlias ?? "cached-login"}
                onChange={(event) => onSave({ profileAlias: event.target.value })}
              >
                {(profiles.length > 0 ? profiles : [{ alias: session.profileAlias ?? "cached-login", maskedIdentifier: "registered" }]).map((profile) => (
                  <option key={profile.alias} value={profile.alias}>
                    {profile.alias}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {session.workflowCompleted ? <p>Completed workflow</p> : null}
        </section>
        <section className="session-details-section">
          <h3>Status</h3>
        {session.gitSummary?.repos?.length ? (
          <div className="git-summary">
            <p>Git receipts</p>
            <ul className="device-list">
              {session.gitSummary.repos.map((repo) => (
                <li key={`${repo.identity}:${repo.resultingHead}`}>
                  <p>
                    {repo.branch || "unknown branch"} · {repo.outcome} · {repo.success ? "success" : "failed"}
                    {repo.pushed ? " · pushed" : ""}
                  </p>
                  <p>
                    Baseline {repo.baselineHead || "none"} → {repo.resultingHead || "none"}
                    {repo.remote ? ` · remote ${repo.remote}` : ""}
                  </p>
                  {repo.sessionId || repo.turnId || repo.commandId ? (
                    <p>
                      Session {repo.sessionId || "none"} · turn {repo.turnId || "none"} · command {repo.commandId || "none"}
                    </p>
                  ) : null}
                  {repo.error ? <p>Git error: {repo.error}</p> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {session.recovery ? (
          <div className="recovery-banner">
            <p>
              {session.recovery.classification === "uncertain"
                ? "The native outcome is uncertain. Blind retry is not offered."
                : `Recovery needed: ${session.recovery.classification}.`}{" "}
              The native or Git outcome is not safe to retry automatically. Exactly-once external side effects are not guaranteed.
            </p>
            {session.recovery.contextLoss ? (
              <p>A fresh native session would lose hidden context and cached tokens. The restored conversation is not identical.</p>
            ) : null}
            {session.recovery.handoff ? (
              <p>Fresh-session handoff was recorded. Send a new prompt only after reviewing the lost native context.</p>
            ) : null}
            <div className="row">
              {session.recovery.actions.includes("retry") ? (
                <button type="button" onClick={() => onRecover("retry")}>
                  Retry verified never started
                </button>
              ) : null}
              {session.recovery.actions.includes("reconcile") ? (
                <button type="button" onClick={() => onRecover("reconcile")}>
                  Reconcile
                </button>
              ) : null}
              {session.recovery.actions.includes("cancel") ? (
                <button type="button" onClick={() => onRecover("cancel")}>
                  Cancel recovery
                </button>
              ) : null}
              {session.recovery.actions.includes("skip") ? (
                <button type="button" onClick={() => onRecover("skip")}>
                  Skip with audit
                </button>
              ) : null}
              {session.recovery.actions.includes("handoff") ? (
                <button type="button" onClick={() => onRecover("handoff")}>
                  Fresh-session handoff
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {session.blockedReason === "dirty_baseline" ? (
          <p>Unrelated dirty files are present. Approve a safe separation strategy before mutating work continues. Existing changes are never stashed, reset, or cleaned automatically.</p>
        ) : null}
        {session.blockedReason === "partial_git_failure" ? (
          <p>One repository succeeded and another failed. Successful commits were kept. The session is paused for reconcile.</p>
        ) : null}
        {session.blockedReason === "missing_receipt" ? (
          <p>A required Git receipt is missing. The session stays blocked until the repository state is reconciled.</p>
        ) : null}
        {session.blockedReason === "repository_lock" ? (
          <p>Another session holds a writable repository lock. This turn waits until that lock is released.</p>
        ) : null}
        {session.blockedReason === "wrong_remote" || session.blockedReason === "wrong_branch" ? (
          <p>Push was refused because the remote or branch did not match the approved target.</p>
        ) : null}
        {session.blockedReason === "push_unreconciled" || session.blockedReason === "push_failed" ? (
          <p>The remote ref did not match the approved local SHA. The session is paused. There is no blind retry and no force push.</p>
        ) : null}
        {session.blockedReason === "default_branch_protected" ? (
          <p>The default branch is protected. Push stays blocked unless owner policy explicitly allows it.</p>
        ) : null}
        {session.blockedReason === "read_only_git_mutation" ? (
          <p>A read-only repository changed during the turn. Writes and Git mutations in read-only roots are denied.</p>
        ) : null}
        {session.blockedReason === "unrelated_dirty_staged" || session.blockedReason === "private_file_staged" ? (
          <p>The commit included unrelated dirty files or private worker state. Those files were not accepted.</p>
        ) : null}
        {session.blockedReason === "destructive_git_denied" ? (
          <p>A destructive Git command was denied. Force push, reset, clean, stash, pull, rebase, and worktree changes stay blocked.</p>
        ) : null}
        {showRunning ? <p>Turn in progress.</p> : null}
        {showWaiting ? (
          <p>
            {`Waiting for an owner ${
              session.state === "awaiting_permission"
                ? "permission decision"
                : session.state === "awaiting_plan_review"
                  ? "plan review"
                  : "answer"
            }. The native turn is still held.`}
          </p>
        ) : null}
        {waiting && reachability !== "online" ? (
          <p>The request remains pending. There is no running animation while the worker is offline.</p>
        ) : null}
        {session.state === "quota_blocked" ? (
          <p>
            Quota is blocked. Queued jobs are retained.
            {session.quotaResetAt ? ` Confirmed retry/reset: ${formatDateTime(session.quotaResetAt)}.` : " No confirmed retry/reset time is recorded."}
          </p>
        ) : null}
        {session.rehydrationRequired ? (
          <div>
            <p>
              Failover requires explicit rehydration onto {session.failoverAlias ?? "another authorized profile"}.
              The previous native session is not assumed to be accessible. Context and cache are lost.
              Queued jobs and the visible transcript are retained. Stale approvals are not replayed.
              The replacement is reseeded with a bounded summary, plan refs, last completed turn, and the current queue.
            </p>
            <button
              type="button"
              onClick={() => {
                if (!session.failoverAlias) return;
                void rehydrateSession(session.id, session.revision, session.failoverAlias)
                  .then((updated) => onSession(updated))
                  .catch(() => onError("Rehydration was rejected."));
              }}
            >
              Rehydrate explicitly
            </button>
          </div>
        ) : null}
        {session.state === "offline" || session.blockedReason === "worker_offline" ? (
          <p>The worker is offline. Queued jobs are retained. This is not a user pause or a quota pause.</p>
        ) : null}
        {session.state === "paused" ? (
          <p>The session is paused by the owner. Resume continues the retained queue.</p>
        ) : null}
        {session.state === "recovering" || session.blockedReason === "needs_recovery" ? (
          <p>The native request is stale or needs recovery. A later answer cannot approve the lost runtime request. Re-elicitation requires an explicit recovery action.</p>
        ) : null}
        {session.blockedReason === "severe_error" || session.workflowRun?.cursor?.reason === "severe_error" ? (
          <p>A severe error paused the remaining workflow. Resume retries only a verified never-started dispatch. Skip with audit does not count as success. Cancel stops the run.</p>
        ) : null}
        {session.state === "awaiting_plan_review" ? (
          <p>Plan Mode stays active until this native review is answered. An Agent-mode follow-up is not sent while the review is pending.</p>
        ) : null}
        {session.nativeSessionRef ? <p>Native session: {session.nativeSessionRef}</p> : null}
        {showQueued ? <p>Work is queued. It has not started.</p> : null}
        {session.archivedAt ? <p>Archived: {formatDateTime(session.archivedAt)}</p> : null}
        </section>
      </div>
      <section className="session-details-section">
        <h3>Scope</h3>
        <dl className="session-details-grid">
          <div>
            <dt>Scope kind</dt>
            <dd>{snapshot?.kind}</dd>
          </div>
          <div>
            <dt>Primary root</dt>
            <dd>{primaryRoot ? `${primaryRoot.relativePath} (${snapshot?.primaryRootId})` : snapshot?.primaryRootId}</dd>
          </div>
          <div>
            <dt>Scope revision</dt>
            <dd>{session.scopeRevision}</dd>
          </div>
        </dl>
        {snapshot?.instruction ? <p>Instruction: {snapshot.instruction}</p> : null}
        <ul className="device-list session-details-roots">
          {snapshot?.roots.map((root) => (
            <li key={`${root.folderId}:${root.relativePath}`}>
              <p>
                {root.relativePath}: {root.access}
              </p>
              <p>Location: {root.folderId}:{root.relativePath}</p>
            </li>
          ))}
        </ul>
      </section>
      <section className="session-details-section">
        <h3>Actions</h3>
        <div className="row">
          <button type="button" onClick={() => onSave()}>
            Rename
          </button>
          {session.archivedAt || canArchive ? (
            <button
              type="button"
              onClick={() => onSave({ archived: session.archivedAt === null, confirmArchive: running ? confirmArchive : true })}
            >
              {session.archivedAt ? "Restore session" : "Archive session"}
            </button>
          ) : null}
          <button type="button" disabled={!canRebind} onClick={() => onSave({ rebind: true })}>
            Rebind idle scope
          </button>
        </div>
        <p className="muted-copy">Rebind requires an idle session and an online worker. A fresh session is the alternative.</p>
      {running && canArchive ? (
        <label>
          <input type="checkbox" checked={confirmArchive} onChange={(event) => onConfirmArchive(event.target.checked)} /> Confirm
          archive of a running session
        </label>
      ) : null}
      {session.blockedReason === "dirty_baseline" ? (
        <button
          type="button"
          onClick={() => {
            void approveDirtyBaseline(session.id, session.revision)
              .then((updated) => {
                onSession(updated);
                onError(null);
              })
              .catch((caught) => onError(requestError(caught, "Dirty baseline approval was rejected")));
          }}
        >
          Approve dirty baseline
        </button>
      ) : null}
      </section>

      {session.workflowRun ? (
        <section className="stack session-details-section" id="workflow-run">
          <h2>Workflow run</h2>
          <p>
            <Link to={`/workflows/${session.workflowRun.definitionId}`}>Open workflow definition</Link>
            {" · "}
            <Link to={`/workflows/${session.workflowRun.definitionId}/runs/${session.workflowRun.id}`}>Open run details</Link>
            {" · "}
            <a href="#workflow-run">Associated run {session.workflowRun.id}</a>
          </p>
          <p>
            Status {session.workflowRun.status}. Run snapshot from start. Cursor index{" "}
            {String(session.workflowRun.cursor.index ?? 0)}.
          </p>
          {session.workflowRun.status === "paused_quota" ? (
            <p>
              Workflow is paused for quota. Queued jobs are retained.
              {session.rehydrationRequired
                ? " Explicit rehydration is required before this run can continue on another authorized profile."
                : " Resume waits for a confirmed reset or an owner action."}
            </p>
          ) : null}
          {runDetail?.progress ? (
            <>
              <p>Current block: {runDetail.progress.currentBlockLabel ?? runDetail.progress.currentBlockId ?? "none"}</p>
              <p>
                Completed prompts: {runDetail.progress.completedPromptCount}. Waiting prompts: {runDetail.progress.waitingPromptCount}.
                Known prompt total: {runDetail.progress.promptCountKnown ? String(runDetail.progress.knownPromptCount ?? 0) : "unknown"}.
              </p>
              <p>
                Succeeded turns: {runDetail.progress.succeededTurns}. Approval answers are not counted as workflow turns.
              </p>
              <p>
                Current mode: {runDetail.progress.currentMode}. Current model: {runDetail.progress.currentModel || "unknown"}.
              </p>
              <p>Iteration: {runDetail.progress.iterationKnown ? runDetail.progress.iteration : "unknown"}</p>
              <p>Progress percentage: unknown totals stay unlabeled. No invented percentage is shown.</p>
              <p>Last activity: {formatDateTime(runDetail.progress.lastActivityAt)}</p>
              <p>Elapsed: {runDetail.progress.elapsedMs == null ? "n/a" : `${runDetail.progress.elapsedMs} ms`}</p>
              <p>Blocked reason: {runDetail.progress.blockedReason ?? "none"}</p>
              {runDetail.progress.error ? <p>Error: {runDetail.progress.error}</p> : null}
              {runDetail.progress.futureKnownPrompts.length > 0 ? (
                <>
                  <p>Future known prompts</p>
                  <ol>
                    {runDetail.progress.futureKnownPrompts.map((item) => (
                      <li key={String(item.blockId)}>
                        {String(item.label ?? item.blockId)} · {String(item.status ?? "pending")}
                      </li>
                    ))}
                  </ol>
                </>
              ) : (
                <p>No later known prompts remain.</p>
              )}
              {runDetail.progress.dynamicPlaceholders.length > 0 ? (
                <p>Later dynamic work is unknown until those blocks run.</p>
              ) : null}
              {runDetail.progress.queuedManualFollowUp.length > 0 ? (
                <>
                  <p>Queued manual follow-up after the reserved workflow segment</p>
                  <ul>
                    {runDetail.progress.queuedManualFollowUp.map((item) => (
                      <li key={String(item.turnId)}>
                        #{String(item.sequence)} {String(item.prompt)}
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>No queued manual follow-up.</p>
              )}
              <p>Serial sequence</p>
              <ol>
                {runDetail.progress.sequence.slice(sequencePage * sequencePageSize, (sequencePage + 1) * sequencePageSize).map((item, itemIndex) => (
                  <li key={`${String(item.frame ?? "")}:${String(item.blockId)}:${itemIndex}`}>
                    {String(item.type)} · {String(item.label ?? item.blockId)} · {String(item.status)}
                    {item.reason ? ` · ${String(item.reason)}` : ""}
                    {item.iteration ? ` · iteration ${String(item.iteration)}` : ""}
                  </li>
                ))}
              </ol>
              {runDetail.progress.sequence.length > sequencePageSize ? (
                <div className="row">
                  <button type="button" disabled={sequencePage === 0} onClick={() => onSequencePage(Math.max(0, sequencePage - 1))}>
                    Previous sequence page
                  </button>
                  <p>
                    Sequence page {sequencePage + 1} of {Math.ceil(runDetail.progress.sequence.length / sequencePageSize)}
                  </p>
                  <button
                    type="button"
                    disabled={(sequencePage + 1) * sequencePageSize >= runDetail.progress.sequence.length}
                    onClick={() => onSequencePage(sequencePage + 1)}
                  >
                    Next sequence page
                  </button>
                </div>
              ) : null}
              {(runDetail.blockRuns ?? [])
                .filter((item) => Array.isArray(item.refs) || (item.output && typeof item.output === "object" && Array.isArray((item.output as { files?: unknown }).files)))
                .map((item) => {
                  const files = Array.isArray(item.refs)
                    ? item.refs
                    : ((item.output as { files?: unknown[] }).files ?? []);
                  return (
                    <div key={String(item.id ?? item.blockId)}>
                      <p>
                        Discovered files: {files.length}
                      </p>
                      <ul>
                        {files.map((file, fileIndex) => {
                          const record = file && typeof file === "object"
                            ? (file as { relativePath?: unknown; size?: unknown; contentHash?: unknown })
                            : {};
                          const path = typeof record.relativePath === "string" ? record.relativePath : "unknown path";
                          const size = typeof record.size === "number" ? ` · ${record.size} bytes` : "";
                          const hash = typeof record.contentHash === "string" ? ` · ${record.contentHash.slice(0, 19)}` : "";
                          return (
                            <li key={`${String(item.blockId)}-${fileIndex}`}>
                              {path}{size}{hash}
                              <button
                                type="button"
                                onClick={() => void onOpenPlan({
                                  path,
                                  size: typeof record.size === "number" ? record.size : undefined,
                                  hash: typeof record.contentHash === "string" ? record.contentHash : undefined,
                                  rootId: typeof (record as { rootId?: unknown }).rootId === "string"
                                    ? (record as { rootId: string }).rootId
                                    : undefined,
                                })}
                              >
                                Open plan preview
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
            </>
          ) : null}
          {planPreview ? (
            <section className="stack">
              <h3>Plan preview</h3>
              <p>{planPreview.path}</p>
              {planPreview.size != null ? <p>{planPreview.size} bytes</p> : null}
              {planPreview.hash ? <p>Hash {planPreview.hash.slice(0, 19)}</p> : null}
              {planPreview.loading ? <p>Loading bounded plan preview from the Mac worker.</p> : null}
              {planPreview.error ? <p>Preview failed: {planPreview.error}</p> : null}
              {planPreview.content ? <pre>{planPreview.content}</pre> : null}
              {planPreview.truncated ? <p>Preview truncated at the bounded size limit.</p> : null}
              <button type="button" onClick={onClosePlan}>
                Close plan preview
              </button>
            </section>
          ) : null}
          {session.workflowRun.completedBadge ? <p>Completed workflow</p> : null}
          {session.workflowRun.pendingAttachmentAsk ? (
            <section className="stack">
              <h3>File changed or missing</h3>
              <p>A frozen attachment is missing or changed. The runtime will not substitute another file.</p>
              <p>
                {session.workflowRun.pendingAttachmentAsk.reason}
                {session.workflowRun.pendingAttachmentAsk.path ? ` · ${session.workflowRun.pendingAttachmentAsk.path}` : ""}
              </p>
              <button
                type="button"
                onClick={() => {
                  void answerWorkflowRun(session.workflowRun!.id, "fail", session.workflowRun!.revision)
                    .then(() => onReload())
                    .catch((caught) => onError(requestError(caught, "Attachment decision was rejected")));
                }}
              >
                Fail run
              </button>
            </section>
          ) : null}
          {session.workflowRun.pendingApproval ? (
            <section className="stack">
              <h3>Application approval</h3>
              <p>This is an application gate. It is not a native permission and not a native plan review.</p>
              {session.workflowRun.pendingApproval.template ? <p>{session.workflowRun.pendingApproval.template}</p> : null}
              <div className="row">
                {session.workflowRun.pendingApproval.decisions.map((decision) => (
                  <button
                    key={decision}
                    type="button"
                    onClick={() => {
                      void answerWorkflowRun(session.workflowRun!.id, decision, session.workflowRun!.revision)
                        .then(() => onReload())
                        .catch((caught) => onError(requestError(caught, "Approval was rejected")));
                    }}
                  >
                    {decision}
                  </button>
                ))}
              </div>
              <p>Cancel is not approve. A denied decision does not continue the run as success.</p>
            </section>
          ) : null}
          <div className="row">
            <button
              type="button"
              disabled={!["queued", "running", "waiting_interaction"].includes(session.workflowRun.status)}
              onClick={() => {
                void pauseWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision)
                  .then(() => onReload())
                  .catch((caught) => onError(requestError(caught, "Workflow pause was rejected")));
              }}
            >
              Pause workflow
            </button>
            <button
              type="button"
              disabled={session.workflowRun.status !== "paused_user"}
              onClick={() => {
                void resumeWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision)
                  .then(() => onReload())
                  .catch((caught) => onError(requestError(caught, "Workflow resume was rejected")));
              }}
            >
              Resume workflow
            </button>
            {session.workflowRun.status === "paused_user" && session.workflowRun.cursor?.reason === "severe_error" ? (
              <button
                type="button"
                onClick={() => {
                  void resumeWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, { skipFailed: true })
                    .then(() => onReload())
                    .catch((caught) => onError(requestError(caught, "Workflow skip was rejected")));
                }}
              >
                Skip failed block
              </button>
            ) : null}
          </div>
          {session.workflowRun.status === "paused_user" ? (
            <section className="stack">
              <h3>Insert prompt while paused</h3>
              <p>This sends one manual prompt at the current safe boundary. Remaining reserved workflow turns keep their order.</p>
              <label>
                Inserted prompt
                <textarea value={insertDraft} onChange={(event) => onInsertDraft(event.target.value)} />
              </label>
              <button
                type="button"
                disabled={insertDraft.trim() === ""}
                onClick={() => {
                  const text = insertDraft.trim();
                  void insertPausedWorkflowRun(session.workflowRun!.id, {
                    expectedRevision: session.workflowRun!.revision,
                    text,
                    clientMessageId: `insert-${Date.now()}`,
                  })
                    .then(() => {
                      onInsertDraft("");
                      return onReload();
                    })
                    .catch((caught) => onError(requestError(caught, "Pause-and-insert was rejected")));
                }}
              >
                Insert prompt while paused
              </button>
            </section>
          ) : null}
          <div className="row">
            <button
              type="button"
              disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
              onClick={() => {
                void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                  cancelUnsent: true,
                  cancelActive: false,
                })
                  .then(() => onReload())
                  .catch((caught) => onError(requestError(caught, "Cancel unsent workflow prompts was rejected")));
              }}
            >
              Cancel unsent workflow prompts
            </button>
            <button
              type="button"
              disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
              onClick={() => {
                void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                  cancelUnsent: false,
                  cancelActive: true,
                })
                  .then(() => onReload())
                  .catch((caught) => onError(requestError(caught, "Cancel active turn was rejected")));
              }}
            >
              Cancel active turn
            </button>
            <button
              type="button"
              disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
              onClick={() => {
                void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                  cancelUnsent: true,
                  cancelActive: true,
                })
                  .then(() => onReload())
                  .catch((caught) => onError(requestError(caught, "Workflow cancel was rejected")));
              }}
            >
              Cancel workflow
            </button>
          </div>
          <p>Pause waits at the next durable boundary. Cancel unsent leaves an in-flight turn running and does not send later prompts. Cancel of the active turn is a separate action and waits for the native outcome. Cancel does not roll back work already changed.</p>
          {(runDetail?.remainingModifications ?? []).length > 0 ? (
            <p>Remaining modifications stay in the repositories. Recovery is explicit. There is no automatic rollback.</p>
          ) : null}
        </section>
      ) : planPreview ? (
        <section className="stack">
          <h3>Plan preview</h3>
          <p>{planPreview.path}</p>
          {planPreview.size != null ? <p>{planPreview.size} bytes</p> : null}
          {planPreview.hash ? <p>Hash {planPreview.hash.slice(0, 19)}</p> : null}
          {planPreview.loading ? <p>Loading bounded plan preview from the Mac worker.</p> : null}
          {planPreview.error ? <p>Preview failed: {planPreview.error}</p> : null}
          {planPreview.content ? <pre>{planPreview.content}</pre> : null}
          {planPreview.truncated ? <p>Preview truncated at the bounded size limit.</p> : null}
          <button type="button" onClick={onClosePlan}>
            Close plan preview
          </button>
        </section>
      ) : null}
      <p className="muted-copy">Native Grok turns use the local ACP adapter. Fixture runtime is test-only and is not production Grok proof.</p>
    </SessionDetailsFrame>
  );
}
