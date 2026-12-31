import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { WorkflowDefinition, WorkflowRunRecord } from "@agentator/contracts";
import { fetchChanges, fetchConversation, fetchWorkflow, fetchWorkflowRuns } from "../../api/client";
import { runProgressLabel, runStatusLabel } from "./previewRows";

async function loadSessionTitles(runs: WorkflowRunRecord[]): Promise<Record<string, string>> {
  const titles: Record<string, string> = {};
  let index = 0;
  async function worker() {
    while (index < runs.length) {
      const current = runs[index];
      index += 1;
      if (!current) continue;
      try {
        const session = await fetchConversation(current.sessionId);
        titles[current.sessionId] = session.title || current.sessionId;
      } catch {
        titles[current.sessionId] = current.sessionId;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, runs.length) }, () => worker()));
  return titles;
}

export function WorkflowHistoryPage() {
  const { workflowId } = useParams();
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const loadGenRef = useRef(0);

  async function loadRuns(id: string, gen: number) {
    const loaded = await fetchWorkflow(id);
    if (gen !== loadGenRef.current) return;
    setDefinition(loaded);
    const listed = await fetchWorkflowRuns(id);
    if (gen !== loadGenRef.current) return;
    setRuns(listed);
    setTitles(await loadSessionTitles(listed));
    setError(null);
  }

  useEffect(() => {
    if (!workflowId) return;
    const gen = ++loadGenRef.current;
    void loadRuns(workflowId, gen).catch(() => {
      if (gen === loadGenRef.current) setError("Workflow runs could not be loaded.");
    });
    cursorReadyRef.current = false;
    void fetchChanges(0)
      .then((changes) => {
        if (gen !== loadGenRef.current) return;
        cursorRef.current = changes.nextCursor;
        cursorReadyRef.current = true;
      })
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      if (document.hidden || !cursorReadyRef.current || !workflowId) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          if (changes.items.length === 0 && !changes.resyncRequired) return undefined;
          return loadRuns(workflowId, loadGenRef.current);
        })
        .catch(() => undefined);
    }, 2500);
    return () => {
      loadGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [workflowId]);

  if (!workflowId) {
    return (
      <section>
        <h1>Workflow runs</h1>
        <p>Choose a workflow from the list.</p>
      </section>
    );
  }

  if (!definition) {
    return (
      <section aria-busy="true">
        <h1>Workflow runs</h1>
        <p>{error ?? "Loading…"}</p>
      </section>
    );
  }

  return (
    <section className="workflow-history-page">
      <p className="workflow-breadcrumb">
        <Link to="/workflows">Workflows</Link>
        <span>/</span>
        <Link to={`/workflows/${definition.id}`}>{definition.name}</Link>
        <span>/</span>
        <span>Runs</span>
      </p>
      <header className="workspace-hero">
        <div>
          <h1>{definition.name}</h1>
          <p className="workspace-subtitle">Past executions keep the program snapshot from when each run started.</p>
        </div>
        <Link to={`/workflows/${definition.id}`} className="btn-primary">
          Edit workflow
        </Link>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <section id="recent-runs">
        <h2>Recent runs</h2>
        {runs.length === 0 ? <p>No runs yet.</p> : null}
        {runs.length > 0 ? (
          <div className="table-wrap workflow-table-wrap">
            <table className="table workflow-table">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Progress</th>
                  <th>Status</th>
                  <th>Open</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((item) => (
                  <tr key={item.id}>
                    <td>{titles[item.sessionId] ?? item.sessionId}</td>
                    <td>{runProgressLabel(item.progress)}</td>
                    <td>
                      <span className={item.status === "completed" ? "pill ok" : item.status === "running" ? "pill warn" : "pill"}>
                        {runStatusLabel(item.status)}
                      </span>
                    </td>
                    <td>
                      <div className="row">
                        <Link to={`/workflows/${definition.id}/runs/${item.id}`} className="btn-secondary">
                          Open
                        </Link>
                        <Link to={`/conversation/${item.sessionId}`}>Open conversation</Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </section>
  );
}