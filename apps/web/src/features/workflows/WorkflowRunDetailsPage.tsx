import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { SessionQueue, SessionRecord, TranscriptMessage, WorkflowDefinition, WorkflowRunRecord } from "@agentator/contracts";
import { fetchAllMessages, fetchChanges, fetchConversation, fetchQueue, fetchWorkflow, fetchWorkflowRun } from "../../api/client";
import { formatDateTime } from "../../formatDate";
import { runProgressLabel, runStatusLabel, sequenceStatusLabel } from "./previewRows";
import { findWorkflowBlockById, workflowStepSummary } from "./tree";

function sequenceTime(value: unknown): string {
  return typeof value === "string" && value !== "" ? formatDateTime(value, "—") : "—";
}

function takeMessageTime(
  messages: TranscriptMessage[],
  used: Set<string>,
  blockId: unknown,
): { started: string | null; finished: string | null } {
  if (typeof blockId !== "string" || blockId === "") return { started: null, finished: null };
  const match = messages.find((item) => item.blockId === blockId && !used.has(item.id));
  if (!match) return { started: null, finished: null };
  used.add(match.id);
  return { started: match.createdAt, finished: null };
}

function queueTimes(queue: SessionQueue | null, blockId: unknown): { started: string | null; finished: string | null } {
  if (!queue || typeof blockId !== "string") return { started: null, finished: null };
  const turns = [queue.active, ...queue.pending, ...(queue.recovering ?? []), ...queue.cancelledUnsent].filter(Boolean);
  const match = turns.find((item) => item?.blockId === blockId);
  return { started: match?.startedAt ?? null, finished: match?.finishedAt ?? null };
}

export function WorkflowRunDetailsPage() {
  const { workflowId, runId } = useParams();
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [run, setRun] = useState<WorkflowRunRecord | null>(null);
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [queue, setQueue] = useState<SessionQueue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const loadGenRef = useRef(0);

  async function load(gen: number) {
    if (!runId) return;
    const loaded = await fetchWorkflowRun(runId);
    if (gen !== loadGenRef.current) return;
    if (workflowId && loaded.definitionId !== workflowId) {
      setRun(null);
      setError("That workflow run does not belong to this workflow.");
      return;
    }
    setRun(loaded);
    const [workflow, conversation, transcript, sessionQueue] = await Promise.all([
      fetchWorkflow(loaded.definitionId),
      fetchConversation(loaded.sessionId).catch(() => null),
      fetchAllMessages(loaded.sessionId).catch(() => []),
      fetchQueue(loaded.sessionId).catch(() => null),
    ]);
    if (gen !== loadGenRef.current) return;
    setDefinition(workflow);
    setSession(conversation);
    setMessages(transcript);
    setQueue(sessionQueue);
    setError(null);
  }

  useEffect(() => {
    if (!runId) return;
    const gen = ++loadGenRef.current;
    cursorReadyRef.current = false;
    void load(gen).catch(() => {
      if (gen === loadGenRef.current) setError("Workflow run could not be loaded.");
    });
    void fetchChanges(0)
      .then((changes) => {
        if (gen !== loadGenRef.current) return;
        cursorRef.current = changes.nextCursor;
        cursorReadyRef.current = true;
      })
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      if (document.hidden || !cursorReadyRef.current) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          if (changes.items.length > 0 || changes.resyncRequired) return load(loadGenRef.current);
          return undefined;
        })
        .catch(() => undefined);
    }, 2500);
    return () => {
      loadGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [runId, workflowId]);

  if (!runId) {
    return (
      <section>
        <h1>Workflow run</h1>
        <p>Choose a run from workflow history.</p>
      </section>
    );
  }

  if (!run) {
    return (
      <section aria-busy="true">
        <h1>Workflow run</h1>
        <p>{error ?? "Loading workflow run…"}</p>
      </section>
    );
  }

  const progress = run.progress;
  const sequence = (progress?.sequence ?? []).filter((item) => item.type === "prompt" || item.status === "waiting_dynamic" || item.known === false);
  const workflowName = definition?.name ?? "Workflow";
  const sessionTitle = session?.title ?? run.sessionId;
  const usedMessages = new Set<string>();
  const currentIndex = sequence.findIndex(
    (item) => item.blockId === progress?.currentBlockId || item.status === "current" || item.status === "running",
  );
  const runProgram = run.program;
  function blockSummary(blockId: unknown): string {
    if (typeof blockId !== "string" || blockId === "") return "—";
    const block = findWorkflowBlockById(runProgram?.blocks, blockId);
    return block ? workflowStepSummary(block) : blockId;
  }
  const currentBlockId = progress?.currentBlockId ?? (currentIndex >= 0 ? sequence[currentIndex]?.blockId : undefined);
  const currentStepValue = currentBlockId ? blockSummary(currentBlockId) : "—";
  const currentStepMeta =
    currentIndex >= 0 && sequence[currentIndex]?.iteration
      ? `Iteration ${String(sequence[currentIndex]?.iteration)}`
      : progress?.currentBlockType
        ? String(progress.currentBlockType)
        : currentBlockId
          ? "In progress"
          : "No current block";

  return (
    <section className="workflow-run-page">
      <p className="workflow-breadcrumb">
        <Link to="/workflows">Workflows</Link>
        <span>/</span>
        <Link to={`/workflows/${workflowId ?? run.definitionId}`}>{workflowName}</Link>
        <span>/</span>
        <Link to={`/workflows/${workflowId ?? run.definitionId}/history?tab=runs`}>History</Link>
        <span>/</span>
        <span>Run details</span>
      </p>
      <header className="workspace-hero">
        <div>
          <h1>Workflow run</h1>
          <p className="workspace-subtitle">
            {workflowName} · {sessionTitle}
          </p>
        </div>
        <Link to={`/sessions/${run.sessionId}`} className="btn-primary">
          Open conversation
        </Link>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <div className="summary-grid workflow-run-summary">
        <article className="card">
          <p className="summary-label">Status</p>
          <p className="summary-value">{runStatusLabel(run.status)}</p>
          <p className="summary-meta">
            Started {formatDateTime(run.createdAt)}
            {run.finishedAt ? ` · finished ${formatDateTime(run.finishedAt)}` : ""}
          </p>
        </article>
        <article className="card">
          <p className="summary-label">Completed prompts</p>
          <p className="summary-value">{runProgressLabel(progress)}</p>
          <p className="summary-meta">{progress?.promptCountKnown ? "Known prompt total" : "Unknown totals stay unknown"}</p>
        </article>
        <article className="card">
          <p className="summary-label">Current step</p>
          <p className="summary-value">{currentStepValue}</p>
          <p className="summary-meta">{currentStepMeta}</p>
        </article>
      </div>
      <p>No invented percentage is shown. Live pause, resume, insert, and cancel stay in the conversation queue.</p>
      <section>
        <h2>Prompt execution history</h2>
        {sequence.length === 0 ? <p>No prompt execution rows yet.</p> : null}
        {sequence.length > 0 ? (
          <div className="table-wrap workflow-table-wrap">
            <table className="table workflow-table">
              <thead>
                <tr>
                  <th>Prompt</th>
                  <th>State</th>
                  <th>Started</th>
                  <th>Finished</th>
                  <th>View</th>
                </tr>
              </thead>
              <tbody>
                {sequence.map((item, index) => {
                  const fromQueue = queueTimes(queue, item.blockId);
                  const fromMessage = takeMessageTime(messages, usedMessages, item.blockId);
                  const started = fromQueue.started ?? fromMessage.started ?? item.startedAt ?? item.started;
                  const finished = fromQueue.finished ?? fromMessage.finished ?? item.finishedAt ?? item.finished;
                  return (
                    <tr key={`${String(item.frame ?? "")}:${String(item.blockId)}:${index}`}>
                      <td>
                        {blockSummary(item.blockId)}
                        {item.iteration ? ` · iteration ${String(item.iteration)}` : ""}
                      </td>
                      <td>
                        <span
                          className={
                            sequenceStatusLabel(item.status) === "Complete" ? "pill ok" : sequenceStatusLabel(item.status) === "Running" ? "pill warn" : "pill"
                          }
                        >
                          {sequenceStatusLabel(item.status)}
                        </span>
                      </td>
                      <td>{sequenceTime(started)}</td>
                      <td>{sequenceTime(finished)}</td>
                      <td>
                        <Link
                          to={
                            typeof item.blockId === "string" && item.blockId !== ""
                              ? `/sessions/${run.sessionId}?block=${encodeURIComponent(item.blockId)}`
                              : `/sessions/${run.sessionId}`
                          }
                          className="btn-secondary"
                        >
                          View
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </section>
  );
}
