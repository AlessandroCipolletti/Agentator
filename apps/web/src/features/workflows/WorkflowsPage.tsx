import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { countWorkflowBlocks, type WorkflowDefinition, type WorkflowIssue, type WorkflowPreview, type WorkflowPreviewStep } from "@agentator/contracts";
import { createWorkflow, fetchChanges, fetchWorkflows, importWorkflow, validateWorkflow } from "../../api/client";

function ImportPreviewSteps({ steps }: { steps: WorkflowPreviewStep[] }) {
  return (
    <ol>
      {steps.map((step) => (
        <li key={step.path}>
          {step.type} · {step.label}
          {step.estimate ? " · estimate" : ""}
          {step.iterations != null ? ` · ${step.iterations} items` : ""}
          {step.note ? ` · ${step.note}` : ""}
          {step.children && step.children.length > 0 ? <ImportPreviewSteps steps={step.children} /> : null}
        </li>
      ))}
    </ol>
  );
}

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
  const [importReview, setImportReview] = useState<{
    program: unknown;
    name: string;
    schemaVersion: number;
    blockCount: number;
    valid: boolean;
    errors: WorkflowIssue[];
    preview: WorkflowPreview | null;
  } | null>(null);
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

  async function reviewImport() {
    try {
      const parsed: unknown = JSON.parse(importText);
      const report = await validateWorkflow({ program: parsed, publish: false });
      const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      setImportReview({
        program: parsed,
        name: typeof record.name === "string" ? record.name : "Untitled workflow",
        schemaVersion: typeof record.schemaVersion === "number" ? record.schemaVersion : 0,
        blockCount: countWorkflowBlocks(record.blocks),
        valid: report.valid,
        errors: report.errors,
        preview: report.preview ?? null,
      });
      setError(report.valid ? null : "Import review found validation errors. Nothing was written.");
    } catch (caught) {
      setImportReview(null);
      setError(caught instanceof Error ? caught.message : "Import JSON could not be reviewed.");
    }
  }

  async function importDraft() {
    if (!importReview || !importReview.valid) {
      setError("Review the import and fix validation errors before writing a draft.");
      return;
    }
    try {
      const created = await importWorkflow({ program: importReview.program });
      setImportText("");
      setImportReview(null);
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
          <textarea
            value={importText}
            onChange={(event) => {
              setImportText(event.target.value);
              setImportReview(null);
            }}
          />
        </label>
        <button type="button" onClick={() => void reviewImport()} disabled={importText.trim() === ""}>
          Review import
        </button>
        {importReview ? (
          <div className="stack">
            <p>
              Review: {importReview.name} · schemaVersion {importReview.schemaVersion} · {importReview.blockCount} blocks
            </p>
            {importReview.errors.length > 0 ? (
              <ul>
                {importReview.errors.map((issue) => (
                  <li key={`${issue.path}:${issue.code}:${issue.message}`}>
                    {issue.path || "program"}: {issue.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p>Import validation passed. Writing a draft will not publish.</p>
            )}
            {importReview.preview ? (
              <div>
                <p>
                  Preview: {importReview.preview.blockCount} blocks
                  {importReview.preview.estimate ? " · dynamic totals are estimates" : ` · prompt total ${importReview.preview.promptCount ?? 0}`}.
                  Preview is not a run.
                </p>
                <ImportPreviewSteps steps={importReview.preview.steps} />
              </div>
            ) : null}
            <button type="button" onClick={() => void importDraft()} disabled={!importReview.valid}>
              Write reviewed draft
            </button>
          </div>
        ) : null}
      </details>
      <p>Published executable workflows can start from the composer. Nested loop and condition runtime is available. Nested builder acceptance remains a later step.</p>
    </section>
  );
}
