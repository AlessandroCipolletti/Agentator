import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Download, Info, Plus, Search, Workflow, X } from "lucide-react";
import {
  countWorkflowBlocks,
  emptyWorkflowDraft,
  type WorkflowDefinition,
  type WorkflowIssue,
  type WorkflowPreview,
  type WorkflowPreviewStep,
} from "@agentator/contracts";
import {
  createWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  fetchChanges,
  fetchWorkflowRunPage,
  fetchWorkflows,
  importWorkflow,
  patchWorkflow,
  validateWorkflow,
} from "../../api/client";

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

function versionLabel(item: WorkflowDefinition): string {
  return item.currentVersion > 0 ? `v${item.currentVersion}` : "Unsaved";
}

function matchesQuery(item: WorkflowDefinition, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  return item.name.toLowerCase().includes(needle) || (item.description ?? "").toLowerCase().includes(needle);
}

async function countRuns(definitionId: string): Promise<{ count: number; complete: boolean } | null> {
  try {
    let count = 0;
    let after: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await fetchWorkflowRunPage(definitionId, after);
      count += result.items.length;
      if (!result.nextCursor) return { count, complete: true };
      after = result.nextCursor;
    }
    return { count, complete: false };
  } catch {
    return null;
  }
}

function runCountLabel(value: { count: number; complete: boolean } | null | undefined): string {
  if (value == null) return "—";
  return value.complete ? String(value.count) : `${value.count}+`;
}

export function WorkflowsPage() {
  const navigate = useNavigate();
  const [items, setItems] = useState<WorkflowDefinition[]>([]);
  const [runCounts, setRunCounts] = useState<Record<string, { count: number; complete: boolean } | null>>({});
  const [query, setQuery] = useState("");
  const [archive, setArchive] = useState("active");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [writing, setWriting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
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
  const cursorReadyRef = useRef(false);
  const createKeyRef = useRef<string | null>(null);
  const loadGenRef = useRef(0);
  const nameRef = useRef<HTMLInputElement>(null);
  const countingRef = useRef(false);
  const pendingCountsRef = useRef<WorkflowDefinition[] | null>(null);

  const visible = useMemo(() => items.filter((item) => matchesQuery(item, query)), [items, query]);

  async function refreshCounts(listed: WorkflowDefinition[], gen: number) {
    if (countingRef.current) {
      pendingCountsRef.current = listed;
      return;
    }
    countingRef.current = true;
    const counts: Record<string, { count: number; complete: boolean } | null> = {};
    try {
      let index = 0;
      async function worker() {
        while (index < listed.length) {
          const current = listed[index];
          index += 1;
          if (!current) continue;
          counts[current.id] = await countRuns(current.id);
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, listed.length) }, () => worker()));
      if (gen === loadGenRef.current) {
        setRunCounts((previous) => ({ ...previous, ...counts }));
      }
    } finally {
      countingRef.current = false;
      const pending = pendingCountsRef.current;
      pendingCountsRef.current = null;
      if (pending) void refreshCounts(pending, loadGenRef.current);
    }
  }

  async function load(nextArchive = archive) {
    const gen = ++loadGenRef.current;
    const params = new URLSearchParams({ archive: nextArchive, limit: "100" });
    const listed = await fetchWorkflows(params.toString());
    if (gen !== loadGenRef.current) return;
    setItems(listed);
    setLoading(false);
    void refreshCounts(listed, gen);
  }

  useEffect(() => {
    cursorReadyRef.current = false;
    void fetchChanges(0)
      .then((changes) => {
        cursorRef.current = changes.nextCursor;
        cursorReadyRef.current = true;
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    setItems([]);
    setLoading(true);
    void load().catch(() => {
      setError("Workflows could not be loaded.");
      setLoading(false);
    });
    const timer = window.setInterval(() => {
      if (document.hidden || !cursorReadyRef.current) return;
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
  }, [archive]);

  useEffect(() => {
    if (!createOpen && !importOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (creating || writing) return;
      setCreateOpen(false);
      setImportOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [createOpen, importOpen, creating, writing]);

  useEffect(() => {
    if (createOpen) nameRef.current?.focus();
  }, [createOpen]);

  function openCreate() {
    setName("");
    setDescription("");
    createKeyRef.current = null;
    setError(null);
    setCreateOpen(true);
  }

  function openImport() {
    setImportText("");
    setImportReview(null);
    setError(null);
    setImportOpen(true);
  }

  async function create() {
    if (name.trim() === "" || creating) return;
    const key = createKeyRef.current ?? crypto.randomUUID();
    createKeyRef.current = key;
    setCreating(true);
    try {
      const draft = emptyWorkflowDraft(name.trim()) as {
        schemaVersion: number;
        name: string;
        description?: string;
        inputs: unknown[];
        blocks: Array<Record<string, unknown>>;
      };
      if (description.trim() !== "") draft.description = description.trim();
      draft.blocks = [
        {
          id: "p1",
          type: "prompt",
          label: "Prompt",
          template: "{{userPrompt}}",
          nativeMode: "agent",
          waitForUser: true,
          retryPolicy: { maxAttempts: 0 },
        },
      ];
      const created = await createWorkflow(
        { name: name.trim(), description: description.trim() || undefined, draft },
        key,
      );
      const active =
        created.currentVersion > 0
          ? created
          : await patchWorkflow(created.id, {
              expectedRevision: created.revision,
              draft,
              publish: true,
            });
      createKeyRef.current = null;
      setCreateOpen(false);
      navigate(`/workflows/${active.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Workflow could not be created.");
    } finally {
      setCreating(false);
    }
  }

  async function reviewImport() {
    if (reviewing || importText.trim() === "") return;
    setReviewing(true);
    try {
      const parsed: unknown = JSON.parse(importText);
      const report = await validateWorkflow({ program: parsed, publish: true });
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
    } finally {
      setReviewing(false);
    }
  }

  async function importDraft() {
    if (!importReview || !importReview.valid || writing) {
      setError("Review the import and fix validation errors before saving.");
      return;
    }
    setWriting(true);
    try {
      const created = await importWorkflow({ program: importReview.program });
      const active =
        created.currentVersion > 0
          ? created
          : await patchWorkflow(created.id, {
              expectedRevision: created.revision,
              draft: importReview.program,
              publish: true,
            });
      setImportText("");
      setImportReview(null);
      setImportOpen(false);
      navigate(`/workflows/${active.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Import was rejected.");
    } finally {
      setWriting(false);
    }
  }

  async function patchFlags(item: WorkflowDefinition, body: Record<string, unknown>) {
    if (busyId) return;
    setBusyId(item.id);
    try {
      await patchWorkflow(item.id, { expectedRevision: item.revision, ...body });
      setError(null);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Workflow could not be updated.");
    } finally {
      setBusyId(null);
    }
  }

  async function duplicate(item: WorkflowDefinition) {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const copy = await duplicateWorkflow(item.id);
      const active =
        copy.currentVersion > 0
          ? copy
          : await patchWorkflow(copy.id, {
              expectedRevision: copy.revision,
              publish: true,
            });
      navigate(`/workflows/${active.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Duplicate failed.");
    } finally {
      setBusyId(null);
    }
  }

  async function removeDraft(item: WorkflowDefinition) {
    if (busyId || item.currentVersion !== 0) return;
    if (!window.confirm("Delete this workflow? This cannot be undone.")) return;
    setBusyId(item.id);
    try {
      await deleteWorkflow(item.id);
      setError(null);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Delete failed.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="workflows-page">
      <header className="workspace-hero">
        <div>
          <h1>Workflows</h1>
          <p className="workspace-subtitle">Create reusable conversation modes with sequential prompts.</p>
        </div>
        <div className="row">
          <button type="button" className="btn-secondary" onClick={openImport}>
            <Download aria-hidden="true" />
            Import
          </button>
          <button type="button" className="btn-primary" onClick={openCreate}>
            <Plus aria-hidden="true" />
            New workflow
          </button>
        </div>
      </header>
      <p className="muted-copy">Custom modes come from definitions you create here. A fresh install has no predefined workflow and no Auto Plan seed.</p>
      {error && !createOpen && !importOpen ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <div className="workflow-toolbar">
        <label className="workflow-search">
          <Search aria-hidden="true" />
          <span className="sr-only">Search workflows</span>
          <input
            type="search"
            value={query}
            placeholder="Search workflows"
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
      </div>
      {loading ? <p aria-busy="true">Loading workflows…</p> : null}
      {!loading && items.length === 0 && archive === "active" ? <p>No workflow definitions yet. Create one to add a custom composer mode.</p> : null}
      {!loading && items.length === 0 && archive !== "active" ? <p>No workflow definitions match this archive filter.</p> : null}
      {!loading && items.length > 0 && visible.length === 0 ? <p>No workflow definitions match this search.</p> : null}
      {visible.length > 0 ? (
        <div className="table-wrap workflow-table-wrap">
          <table className="table workflow-table">
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Version</th>
                <th>Status</th>
                <th>Runs</th>
                <th>Edit</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((item) => (
                <tr key={item.id}>
                  <td>
                    <Link to={`/workflows/${item.id}`} className="workflow-name">
                      <Workflow aria-hidden="true" />
                      <span>
                        <strong>{item.name}</strong>
                        {item.description ? <span>{item.description}</span> : null}
                      </span>
                    </Link>
                  </td>
                  <td>{versionLabel(item)}</td>
                  <td>
                    <span className={item.enabled ? "pill ok" : "pill"}>{item.enabled ? "Enabled" : "Disabled"}</span>
                    {item.archived ? <span className="pill">Archived</span> : null}
                  </td>
                  <td>{runCountLabel(runCounts[item.id])}</td>
                  <td>
                    <div className="workflow-row-actions">
                      <Link to={`/workflows/${item.id}`} className="btn-secondary">
                        Edit
                      </Link>
                      <details className="workflow-more">
                        <summary aria-label={`More actions for ${item.name}`}>More</summary>
                        <div className="workflow-more-menu">
                          <Link to={`/workflows/${item.id}/preview`}>Preview</Link>
                          <Link to={`/workflows/${item.id}/history`}>History</Link>
                          <button type="button" disabled={busyId === item.id} onClick={() => void duplicate(item)}>
                            Duplicate
                          </button>
                          <button type="button" disabled={busyId === item.id} onClick={() => void patchFlags(item, { enabled: !item.enabled })}>
                            {item.enabled ? "Disable" : "Enable"}
                          </button>
                          <button type="button" disabled={busyId === item.id} onClick={() => void patchFlags(item, { archived: !item.archived })}>
                            {item.archived ? "Unarchive" : "Archive"}
                          </button>
                          {item.currentVersion === 0 ? (
                            <button type="button" disabled={busyId === item.id} onClick={() => void removeDraft(item)}>
                              Delete
                            </button>
                          ) : null}
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="notice workflow-notice">
        <Info aria-hidden="true" />
        <p>Workflows are created and maintained by you. Each run stays in a single conversation.</p>
      </div>
      <p className="muted-copy">Saved workflows can start from the composer.</p>

      {createOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            if (!creating) setCreateOpen(false);
          }}
        >
          <div
            className="modal workflow-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="create-workflow-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="workflow-modal-head">
              <div>
                <h2 id="create-workflow-title">Create workflow</h2>
                <p className="workspace-subtitle">Define a reusable conversation mode.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close create workflow"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
              >
                <X aria-hidden="true" />
              </button>
            </header>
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
                Workflow name
                <input ref={nameRef} value={name} maxLength={191} onChange={(event) => setName(event.target.value)} />
              </label>
              <label>
                Description
                <textarea
                  value={description}
                  maxLength={1000}
                  placeholder="Describe what this workflow does..."
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
              <div className="row workflow-modal-actions">
                <button type="button" disabled={creating} onClick={() => setCreateOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={creating || name.trim() === ""}>
                  <Plus aria-hidden="true" />
                  {creating ? "Creating…" : "Create workflow"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {importOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            if (!writing) setImportOpen(false);
          }}
        >
          <div
            className="modal workflow-modal workflow-import-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="import-workflow-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="workflow-modal-head">
              <div>
                <h2 id="import-workflow-title">Import a draft</h2>
                <p className="workspace-subtitle">Import writes a draft only. It does not publish or seed a built-in workflow.</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close import"
                disabled={writing}
                onClick={() => setImportOpen(false)}
              >
                <X aria-hidden="true" />
              </button>
            </header>
            {error ? (
              <div className="banner banner-error" role="alert">
                <p>{error}</p>
              </div>
            ) : null}
            <div className="stack">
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
              <button type="button" onClick={() => void reviewImport()} disabled={reviewing || importText.trim() === ""}>
                {reviewing ? "Reviewing…" : "Review import"}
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
                  <p>Import validation passed.</p>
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
                <button type="button" onClick={() => void importDraft()} disabled={!importReview.valid || writing}>
                  {writing ? "Saving…" : "Save imported workflow"}
                </button>
              </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
