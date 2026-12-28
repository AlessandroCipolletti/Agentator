import { Check, Circle, PanelRightClose, PanelRightOpen, Pause, Play, Square } from "lucide-react";
import type { SessionQueue, SessionRecord, WorkflowRunRecord } from "@agentator/contracts";
import { sessionStatusLabel, statusClass } from "./conversationHelpers";

type SequenceItem = Record<string, unknown>;

function sequenceStatus(item: SequenceItem): string {
  return String(item.status ?? "pending");
}

function isDone(status: string): boolean {
  return ["completed", "succeeded", "done", "skipped"].includes(status);
}

function isActive(status: string): boolean {
  return ["running", "active", "in_progress"].includes(status);
}

export function PromptQueue({
  open,
  session,
  queue,
  runDetail,
  workflowName,
  reachability,
  queuePage,
  sequencePageSize,
  focusBlockId = null,
  onToggle,
  onQueuePage,
  onPause,
  onResume,
  onStop,
  onCancelUnsent,
}: {
  open: boolean;
  session: SessionRecord;
  queue: SessionQueue | null;
  runDetail: WorkflowRunRecord | null;
  workflowName: string | null;
  reachability: string;
  queuePage: number;
  sequencePageSize: number;
  focusBlockId?: string | null;
  onToggle: () => void;
  onQueuePage: (page: number) => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onCancelUnsent: (turnId: string) => void;
}) {
  const status = sessionStatusLabel(session, reachability, false);
  const progress = runDetail?.progress;
  const pending = queue?.pending ?? [];
  const generated = (progress?.sequence ?? []).filter((item) => {
    const blockId = String(item.blockId ?? "");
    const listed = new Set([String(queue?.active?.blockId ?? ""), ...pending.map((entry) => String(entry.blockId ?? ""))]);
    return ["queued", "pending", "waiting", "waiting_dynamic"].includes(sequenceStatus(item)) && blockId !== "" && !listed.has(blockId);
  });
  const sequence = progress?.sequence ?? [];
  const showSequence = sequence.length > 0;
  const pendingRows = [
    ...pending.map((item) => ({ kind: "pending" as const, item })),
    ...generated.map((item) => ({ kind: "generated" as const, item })),
  ];
  const pendingCount =
    pending.length +
    (progress?.sequence ?? []).filter((item) => ["queued", "pending", "waiting", "waiting_dynamic"].includes(sequenceStatus(item))).length;
  const completed = progress?.completedPromptCount ?? session.completedCount ?? 0;
  const knownTotal = progress?.promptCountKnown ? progress.knownPromptCount : session.promptCountKnown === false ? null : session.promptCount;
  const progressLabel =
    knownTotal != null
      ? `${completed} of ${knownTotal} prompts complete`
      : `Completed ${completed} · total unknown`;
  const sequencePageCount = Math.max(1, Math.ceil(sequence.length / sequencePageSize));
  const visibleSequence = sequence.slice(queuePage * sequencePageSize, (queuePage + 1) * sequencePageSize);
  const progressRatio = knownTotal != null && knownTotal > 0 ? Math.min(1, completed / knownTotal) : null;

  if (!open) {
    return (
      <aside className="prompt-queue collapsed">
        <button type="button" className="icon-button" aria-label="Show prompt queue" onClick={onToggle}>
          <PanelRightOpen aria-hidden="true" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="prompt-queue" aria-label="Prompt queue">
      <div className="prompt-queue-head">
        <h2>Prompt queue</h2>
        <button type="button" className="icon-button" aria-label="Hide prompt queue" onClick={onToggle}>
          <PanelRightClose aria-hidden="true" />
        </button>
      </div>
      {session.workflowRun ? (
        <div className="prompt-queue-run">
          <div>
            <strong>{workflowName || "Workflow"}</strong>
            <p>User-created workflow · v{session.workflowRun.version}</p>
          </div>
          <span className={`pill ${statusClass(status)}`}>{status}</span>
        </div>
      ) : (
        <div className="prompt-queue-run">
          <div>
            <strong>Manual prompts</strong>
            <p>Queued work stays on the server.</p>
          </div>
          <span className={`pill ${statusClass(status)}`}>{status}</span>
        </div>
      )}
      <p className="prompt-queue-progress">{progressLabel}</p>
      {progressRatio != null ? (
        <div className="queue-progress-track" aria-hidden="true">
          <span style={{ width: `${Math.round(progressRatio * 100)}%` }} />
        </div>
      ) : null}
      <p className="muted-copy">Progress percentage: unknown totals stay unlabeled. No invented percentage is shown.</p>
      {session.state === "queued" ? <p>Work is queued. It has not started.</p> : null}

      {(queue?.recovering ?? []).map((item) => (
        <p key={item.id} className="queue-item">
          Recovering: {item.status} · {item.prompt ?? "pending prompt"} · {item.errorSummary ?? "needs recovery"}
        </p>
      ))}

      {queue?.active ? (
        <p className="queue-item">
          Active: {queue.active.status} · {queue.active.origin === "workflow" || queue.active.runId ? "generated" : "manual"} · {queue.active.prompt}
          {queue.active.blockId ? ` · block ${queue.active.blockId}` : ""}
          {queue.active.durationMs != null ? ` · ${queue.active.durationMs} ms` : ""}
          {queue.active.errorSummary ? ` · ${queue.active.errorSummary}` : ""}
          {queue.active.usage ? ` · usage recorded` : ""}
        </p>
      ) : showSequence ? null : (
        <p>No active turn.</p>
      )}

      {showSequence ? (
        <ol className="queue-steps">
          {visibleSequence.map((item, index) => {
            const itemStatus = sequenceStatus(item);
            const done = isDone(itemStatus);
            const active = isActive(itemStatus);
            const absoluteIndex = queuePage * sequencePageSize + index;
            const blockId = String(item.blockId ?? "");
            const focused = Boolean(focusBlockId && blockId === focusBlockId);
            return (
              <li
                key={`${String(item.frame ?? "")}:${String(item.blockId)}:${absoluteIndex}`}
                id={blockId ? `queue-block-${blockId}` : undefined}
                className={`${active ? "queue-step active" : "queue-step"}${focused ? " focused-block" : ""}`}
              >
                <span className="queue-step-index">{String(absoluteIndex + 1).padStart(2, "0")}</span>
                <span className="queue-step-icon" aria-hidden="true">
                  {done ? <Check /> : <Circle />}
                </span>
                <span>
                  <strong>{String(item.label ?? item.blockId ?? "Prompt")}</strong>
                  <em>{itemStatus}</em>
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <>
          <ol className="queue-steps">
            {pendingRows.slice(queuePage * sequencePageSize, (queuePage + 1) * sequencePageSize).map((row, index) => {
              if (row.kind === "pending") {
                const item = row.item;
                const focused = Boolean(focusBlockId && item.blockId === focusBlockId);
                return (
                  <li
                    key={item.id}
                    id={item.blockId ? `queue-block-${item.blockId}` : undefined}
                    className={focused ? "queue-step focused-block" : "queue-step"}
                  >
                    <span className="queue-step-index">{String(queuePage * sequencePageSize + index + 1).padStart(2, "0")}</span>
                    <span className="queue-step-icon" aria-hidden="true">
                      <Circle />
                    </span>
                    <span>
                      <strong>{item.prompt}</strong>
                      <em>
                        {item.status}: {item.origin === "workflow" || item.runId ? "generated" : "manual"}
                        {item.blockId ? ` · block ${item.blockId}` : ""}
                      </em>
                      <button type="button" onClick={() => onCancelUnsent(item.id)}>
                        Cancel unsent
                      </button>
                    </span>
                  </li>
                );
              }
              const item = row.item;
              const blockId = String(item.blockId ?? "");
              const focused = Boolean(focusBlockId && blockId === focusBlockId);
              return (
                <li
                  key={`generated-${String(item.frame ?? "")}-${String(item.blockId)}`}
                  id={blockId ? `queue-block-${blockId}` : undefined}
                  className={focused ? "queue-step focused-block" : "queue-step"}
                >
                  <span className="queue-step-index">{String(queuePage * sequencePageSize + index + 1).padStart(2, "0")}</span>
                  <span className="queue-step-icon" aria-hidden="true">
                    <Circle />
                  </span>
                  <span>
                    <strong>{String(item.label ?? item.blockId)}</strong>
                    <em>
                      {String(item.status)}: generated · {String(item.label ?? item.blockId)} · block {String(item.blockId)}
                      {item.iteration ? ` · iteration ${String(item.iteration)}` : ""}
                    </em>
                  </span>
                </li>
              );
            })}
          </ol>
        </>
      )}

      {showSequence
        ? pending.map((item) => (
            <p key={item.id} className="queue-item">
              {item.status}: {item.origin === "workflow" || item.runId ? "generated" : "manual"} · {item.prompt}
              {item.blockId ? ` · block ${item.blockId}` : ""}
              <button type="button" onClick={() => onCancelUnsent(item.id)}>
                Cancel unsent
              </button>
            </p>
          ))
        : null}

      {(showSequence ? sequence.length : pendingCount) > sequencePageSize ? (
        <div className="row">
          <button type="button" disabled={queuePage === 0} onClick={() => onQueuePage(Math.max(0, queuePage - 1))}>
            Previous queue page
          </button>
          <p>
            Queue page {queuePage + 1} of {showSequence ? sequencePageCount : Math.ceil(pendingCount / sequencePageSize)}
          </p>
          <button
            type="button"
            disabled={(queuePage + 1) * sequencePageSize >= (showSequence ? sequence.length : pendingCount)}
            onClick={() => onQueuePage(queuePage + 1)}
          >
            Next queue page
          </button>
        </div>
      ) : null}

      {(queue?.cancelledUnsent ?? []).length > 0 ? (
        <>
          <p>Cancelled unsent items remain visible and were not executed.</p>
          <ul>
            {(queue?.cancelledUnsent ?? []).map((item) => (
              <li key={item.id}>
                {item.status}: {item.prompt}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <div className="prompt-queue-controls">
        {session.state === "paused" ? (
          <button type="button" onClick={onResume}>
            <Play aria-hidden="true" />
            Resume
          </button>
        ) : (
          <button type="button" onClick={onPause}>
            <Pause aria-hidden="true" />
            Pause
          </button>
        )}
        <button type="button" onClick={onStop}>
          <Square aria-hidden="true" />
          Stop / cancel
        </button>
      </div>
      <p className="muted-copy">Queue persists if you close this page.</p>
      <p className="muted-copy">Pause waits for a safe turn boundary. Stop / cancel is a separate action and does not roll back completed work.</p>
    </aside>
  );
}
