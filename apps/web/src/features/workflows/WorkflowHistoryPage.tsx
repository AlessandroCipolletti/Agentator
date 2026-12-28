import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { WorkflowDefinition, WorkflowRunRecord, WorkflowVersionRecord } from "@agentator/contracts";
import { fetchChanges, fetchConversation, fetchWorkflow, fetchWorkflowRuns, fetchWorkflowVersion } from "../../api/client";
import { BlockEditor } from "./BlockEditor";
import { asBlocks } from "./tree";
import { runProgressLabel, runStatusLabel } from "./previewRows";

type HistoryTab = "versions" | "runs";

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
  const { workflowId, version } = useParams();
  const [search, setSearch] = useSearchParams();
  const tab: HistoryTab = search.get("tab") === "runs" ? "runs" : "versions";
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [viewing, setViewing] = useState<WorkflowVersionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const loadGenRef = useRef(0);

  const viewingVersion = version ? Number(version) : null;

  async function loadHistory(id: string, gen: number) {
    const loaded = await fetchWorkflow(id);
    if (gen !== loadGenRef.current) return;
    setDefinition(loaded);
    const history: WorkflowVersionRecord[] = [];
    for (let next = loaded.currentVersion; next >= 1; next -= 1) {
      history.push(await fetchWorkflowVersion(id, next));
      if (gen !== loadGenRef.current) return;
    }
    setVersions(history);
    const listed = await fetchWorkflowRuns(id);
    if (gen !== loadGenRef.current) return;
    setRuns(listed);
    setTitles(await loadSessionTitles(listed));
    if (gen !== loadGenRef.current) return;
    if (version && (!Number.isInteger(viewingVersion) || (viewingVersion ?? 0) < 1)) {
      setViewing(null);
      setError("That published version could not be loaded.");
      return;
    }
    if (viewingVersion && Number.isInteger(viewingVersion) && viewingVersion > 0) {
      try {
        const published = await fetchWorkflowVersion(id, viewingVersion);
        if (gen !== loadGenRef.current) return;
        setViewing(published);
      } catch {
        if (gen !== loadGenRef.current) return;
        setViewing(null);
        setError("That published version could not be loaded.");
        return;
      }
    } else {
      setViewing(null);
    }
    setError(null);
  }

  useEffect(() => {
    if (!workflowId) return;
    const gen = ++loadGenRef.current;
    void loadHistory(workflowId, gen).catch(() => {
      if (gen === loadGenRef.current) setError("Workflow history could not be loaded.");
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
          return loadHistory(workflowId, loadGenRef.current);
        })
        .catch(() => undefined);
    }, 2500);
    return () => {
      loadGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [workflowId, viewingVersion, version]);

  useEffect(() => {
    if (tab !== "runs") return;
    document.getElementById("recent-runs")?.scrollIntoView({ block: "start" });
  }, [tab, definition?.id]);

  const currentVersion = definition?.currentVersion ?? 0;
  const versionRows = useMemo(() => versions, [versions]);

  if (!workflowId) {
    return (
      <section>
        <h1>Workflow history</h1>
        <p>Choose a workflow from the list.</p>
      </section>
    );
  }

  if (!definition) {
    return (
      <section aria-busy="true">
        <h1>Workflow history</h1>
        <p>{error ?? "Loading workflow history…"}</p>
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
        <span>History</span>
      </p>
      <header className="workspace-hero">
        <div>
          <h1>{definition.name}</h1>
          <p className="workspace-subtitle">Version history and executions.</p>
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
      <div className="inbox-filters" role="tablist" aria-label="History tabs">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "versions"}
          className={tab === "versions" ? "inbox-filter selected" : "inbox-filter"}
          onClick={() => {
            setSearch({});
            document.getElementById("published-versions")?.scrollIntoView({ block: "start" });
          }}
        >
          Versions
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "runs"}
          className={tab === "runs" ? "inbox-filter selected" : "inbox-filter"}
          onClick={() => {
            setSearch({ tab: "runs" });
            document.getElementById("recent-runs")?.scrollIntoView({ block: "start" });
          }}
        >
          Run history
        </button>
      </div>
        <section id="published-versions">
          <h2>Published versions</h2>
          {versionRows.length === 0 ? <p>No published versions yet.</p> : null}
          {versionRows.length > 0 ? (
            <div className="table-wrap workflow-table-wrap">
              <table className="table workflow-table">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Created</th>
                    <th>View</th>
                  </tr>
                </thead>
                <tbody>
                  {versionRows.map((item) => (
                    <tr key={item.version}>
                      <td>v{item.version}</td>
                      <td>{item.createdAt}</td>
                      <td>
                        {item.version === currentVersion ? <span className="pill ok">Current</span> : null}{" "}
                        <Link to={`/workflows/${definition.id}/history/${item.version}`} className="btn-secondary">
                          View
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
        <section id="recent-runs">
          <h2>Recent runs</h2>
          <p>Historical runs keep the pinned published version. Editing or publishing a later version does not rewrite an existing run.</p>
          {runs.length === 0 ? <p>No runs yet.</p> : null}
          {runs.length > 0 ? (
            <div className="table-wrap workflow-table-wrap">
              <table className="table workflow-table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Version</th>
                    <th>Progress</th>
                    <th>Status</th>
                    <th>Open</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((item) => (
                    <tr key={item.id}>
                      <td>{titles[item.sessionId] ?? item.sessionId}</td>
                      <td>v{item.version}</td>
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
      {viewing ? (
        <section className="stack">
          <h2>Read-only version {viewing.version}</h2>
          <p>Published program. This view cannot be edited. Viewing an old version does not change a pinned run.</p>
          <BlockEditor blocks={asBlocks(viewing.program.blocks)} program={viewing.program} catalogue={null} readOnly onBlocks={() => undefined} />
          <details>
            <summary>Published JSON</summary>
            <pre className="plan-preview">{JSON.stringify(viewing.program, null, 2)}</pre>
          </details>
        </section>
      ) : null}
    </section>
  );
}
