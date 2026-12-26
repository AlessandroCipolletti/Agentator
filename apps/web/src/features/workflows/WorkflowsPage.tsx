import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { WorkflowDefinition } from "@agentator/contracts";
import { createWorkflow, fetchChanges, fetchWorkflows, importWorkflow } from "../../api/client";

export function WorkflowsPage() {
  const navigate = useNavigate();
  const [items, setItems] = useState<WorkflowDefinition[]>([]);
  const [query, setQuery] = useState("");
  const [archive, setArchive] = useState("active");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [importText, setImportText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const cursorRef = useRef(0);
  const createKeyRef = useRef<string | null>(null);

  async function load(nextQuery = query, nextArchive = archive) {
    const params = new URLSearchParams({ archive: nextArchive, limit: "50" });
    if (nextQuery.trim() !== "") params.set("q", nextQuery.trim());
    const listed = await fetchWorkflows(params.toString());
    setItems(listed);
    setLoading(false);
  }

  useEffect(() => {
    void load().catch(() => {
      setError("Workflows could not be loaded.");
      setLoading(false);
    });
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          if (changes.items.length > 0 || changes.resyncRequired) return load();
          return undefined;
        })
        .catch(() => load().catch(() => undefined));
    }, 2500);
    const catchUp = () => {
      if (document.visibilityState === "visible") void load().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("focus", catchUp);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("focus", catchUp);
    };
  }, [query, archive]);

  async function create() {
    if (name.trim() === "" || creating) return;
    const key = createKeyRef.current ?? crypto.randomUUID();
    createKeyRef.current = key;
    setCreating(true);
    try {
      const created = await createWorkflow({ name: name.trim(), description: description.trim() || undefined }, key);
      createKeyRef.current = null;
      navigate(`/workflows/${created.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Workflow could not be created.");
    } finally {
      setCreating(false);
    }
  }

  async function importDraft() {
    try {
      const parsed: unknown = JSON.parse(importText);
      const created = await importWorkflow({ program: parsed });
      setImportText("");
      navigate(`/workflows/${created.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Import writes a draft only and was rejected.");
    }
  }

  return (
    <section className="stack workflow-stack">
      <h1>Workflows</h1>
      <p>Custom modes come from definitions you create here. A fresh install has no predefined workflow and no Auto Plan seed.</p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label>
          New workflow name
          <input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Description
          <input value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <button type="submit" disabled={creating || name.trim() === ""}>
          {creating ? "Creating…" : "Create workflow"}
        </button>
      </form>
      <label>
        Search
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <label>
        Archive filter
        <select value={archive} onChange={(event) => setArchive(event.target.value)}>
          <option value="active">Active</option>
          <option value="archived">Archived</option>
          <option value="all">All</option>
        </select>
      </label>
      {loading ? <p aria-busy="true">Loading workflows…</p> : null}
      {!loading && items.length === 0 && query.trim() === "" ? <p>No workflow definitions yet. Create one to add a custom composer mode.</p> : null}
      {!loading && items.length === 0 && query.trim() !== "" ? <p>No workflow definitions match this search.</p> : null}
      <ul className="device-list">
        {items.map((item) => (
          <li key={item.id}>
            <p>
              <Link to={`/workflows/${item.id}`}>{item.name}</Link>
            </p>
            <p>
              {item.enabled ? "Enabled" : "Disabled"} · {item.archived ? "Archived" : "Active"} · version {item.currentVersion} · revision {item.revision}
            </p>
            {item.description ? <p>{item.description}</p> : null}
          </li>
        ))}
      </ul>
      <details>
        <summary>Import a draft</summary>
        <p>Import writes a draft only. It does not publish or seed a built-in workflow.</p>
        <label>
          Workflow JSON
          <textarea value={importText} onChange={(event) => setImportText(event.target.value)} />
        </label>
        <button type="button" onClick={() => void importDraft()} disabled={importText.trim() === ""}>
          Import draft
        </button>
      </details>
      <p>Run history stays empty until workflow execution exists.</p>
    </section>
  );
}
