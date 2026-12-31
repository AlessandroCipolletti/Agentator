import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  WORKFLOW_MAX_DESCRIPTION,
  WORKFLOW_MAX_INPUTS,
  WORKFLOW_MAX_NAME,
  validateWorkflowProgram,
  type CapabilityCatalogue,
  type WorkflowDefinition,
  type WorkflowInput,
  type WorkflowIssue,
  type WorkflowProgram,
} from "@agentator/contracts";
import {
  deleteWorkflow,
  duplicateWorkflow,
  exportWorkflow,
  fetchCapabilities,
  fetchChanges,
  fetchWorkflow,
  patchWorkflow,
} from "../../api/client";
import { BlockEditor } from "./BlockEditor";
import { asProgram, programWithMeta } from "./program";
import { asBlocks } from "./tree";

function cleanProgram(program: WorkflowProgram): WorkflowProgram {
  return JSON.parse(JSON.stringify(program)) as WorkflowProgram;
}

function downloadJson(filename: string, value: unknown) {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function WorkflowEditorPage() {
  const { workflowId } = useParams();
  const navigate = useNavigate();
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [program, setProgram] = useState<WorkflowProgram>(asProgram(null, "Untitled workflow"));
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [jsonText, setJsonText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "pending" | "saving" | "saved">("idle");
  const [serverErrors, setServerErrors] = useState<WorkflowIssue[]>([]);
  const dirtyRef = useRef(false);
  const jsonDirtyRef = useRef(false);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [focusIssuePath, setFocusIssuePath] = useState<string | null>(null);

  function markDirty() {
    dirtyRef.current = true;
    jsonDirtyRef.current = false;
    setDirty(true);
  }

  function confirmLeave() {
    if (!dirtyRef.current) return true;
    return window.confirm("Discard unsaved changes?");
  }

  const draft = useMemo(() => programWithMeta(program, name, description), [program, name, description]);
  const catalogueOptions = useMemo(
    () => ({
      modes: catalogue?.modes.map((item) => item.id),
      models: catalogue?.models.map((item) => item.id),
      speedExposed: catalogue?.speedExposed ?? true,
      effortExposed: catalogue?.effortExposed ?? true,
    }),
    [catalogue],
  );
  const validation = useMemo(() => validateWorkflowProgram(draft, catalogueOptions), [draft, catalogueOptions]);
  const publishValidation = useMemo(() => validateWorkflowProgram(draft, { ...catalogueOptions, publish: true }), [draft, catalogueOptions]);
  const displayErrors = serverErrors.length > 0 ? serverErrors : validation.errors;
  async function load(id: string) {
    const loaded = await fetchWorkflow(id);
    setDefinition(loaded);
    setName(loaded.name);
    setDescription(loaded.description ?? "");
    const nextProgram = asProgram(loaded.program ?? loaded.draft, loaded.name);
    setProgram(nextProgram);
    dirtyRef.current = false;
    jsonDirtyRef.current = false;
    setDirty(false);
    setSaveState(loaded.saved ? "saved" : "idle");
    setJsonText(JSON.stringify(programWithMeta(nextProgram, loaded.name, loaded.description ?? ""), null, 2));
  }

  useEffect(() => {
    void fetchCapabilities().then(setCatalogue).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!workflowId) return;
    cursorReadyRef.current = false;
    void load(workflowId).catch(() => setError("Workflow could not be loaded."));
    void fetchChanges(0)
      .then((changes) => {
        cursorRef.current = changes.nextCursor;
        cursorReadyRef.current = true;
      })
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      if (document.hidden || !cursorReadyRef.current) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          const touched = changes.items.some((item) => item.entityType === "workflow" && item.entityId === workflowId);
          if (!touched && !changes.resyncRequired) return undefined;
          if (dirtyRef.current) {
            setError("This workflow changed on another client. Reload before saving.");
            return undefined;
          }
          return load(workflowId);
        })
        .catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [workflowId]);

  useEffect(() => {
    if (jsonDirtyRef.current) return;
    setJsonText(JSON.stringify(draft, null, 2));
  }, [draft]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  async function persist() {
    if (!definition || saving || !publishValidation.ok) return;
    setSaving(true);
    setSaveState("saving");
    try {
      const updated = await patchWorkflow(definition.id, {
        expectedRevision: definition.revision,
        name: name.trim(),
        description: description.trim() === "" ? null : description.trim(),
        program: cleanProgram(draft),
      });
      setDefinition(updated);
      dirtyRef.current = false;
      setDirty(false);
      setSaveState("saved");
      setNotice(null);
      setError(null);
      setServerErrors([]);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      const details = (caught as Error & { details?: { errors?: WorkflowIssue[] } }).details;
      if (Array.isArray(details?.errors)) setServerErrors(details.errors);
      setSaveState("pending");
      setError(status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    if (!definition || !dirty) {
      if (definition?.saved && !dirty) setSaveState("saved");
      return;
    }
    if (!publishValidation.ok) {
      setSaveState("idle");
      return;
    }
    setSaveState("pending");
    const timer = window.setTimeout(() => {
      void persist();
    }, 500);
    return () => window.clearTimeout(timer);
  }, [definition, draft, name, description, dirty, publishValidation.ok]);

  async function patchFlags(body: Record<string, unknown>) {
    if (!definition || busy || saving) return;
    setBusy(true);
    try {
      const updated = await patchWorkflow(definition.id, { expectedRevision: definition.revision, ...body });
      setDefinition(updated);
      setError(null);
      await load(updated.id);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      setError(status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Update failed.");
    } finally {
      setBusy(false);
    }
  }

  if (!workflowId) {
    return (
      <section>
        <h1>Workflow</h1>
        <p>Choose a workflow from the list.</p>
      </section>
    );
  }

  if (!definition) {
    return (
      <section aria-busy="true">
        <h1>Workflow</h1>
        <p>{error ?? "Loading workflow…"}</p>
      </section>
    );
  }

  return (
    <section className="workflow-builder">
      <p className="workflow-breadcrumb">
        <Link
          to="/workflows"
          onClick={(event) => {
            if (!confirmLeave()) event.preventDefault();
          }}
        >
          Workflows
        </Link>
        <span>/</span>
        <span>{definition.name}</span>
        <span>/</span>
        <span>Editor</span>
      </p>
      <header className="workspace-hero">
        <div>
          <h1>{definition.name}</h1>
          <p className="workspace-subtitle">
            {description.trim() === "" ? "User-created workflow" : description}
            {saveState === "pending" ? " · Save pending…" : ""}
            {saveState === "saving" ? " · Saving…" : ""}
            {saveState === "saved" && !dirty ? " · Saved" : ""}
            {dirty && !publishValidation.ok ? " · Incomplete (not saved)" : ""}
          </p>
        </div>
        <div className="row">
          <Link
            to={`/workflows/${definition.id}/preview`}
            className="btn-secondary"
            onClick={(event) => {
              if (!confirmLeave()) event.preventDefault();
            }}
          >
            Preview
          </Link>
          <Link
            to={`/workflows/${definition.id}/history?tab=runs`}
            className="btn-secondary"
            onClick={(event) => {
              if (!confirmLeave()) event.preventDefault();
            }}
          >
            Runs
          </Link>
        </div>
      </header>
      <p>
        {definition.saved ? "Ready to run" : "Not saved yet"} · {definition.enabled ? "enabled" : "disabled"} · {definition.archived ? "archived" : "active"}
      </p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
          {error.includes("another client") ? (
            <button
              type="button"
              onClick={() => {
                if (!workflowId) return;
                void load(workflowId)
                  .then(() => setError(null))
                  .catch(() => setError("Workflow could not be loaded."));
              }}
            >
              Reload workflow
            </button>
          ) : null}
        </div>
      ) : null}
      {notice ? <p>{notice}</p> : null}
      <details className="workflow-settings">
        <summary>Workflow settings</summary>
        <label>
          Name
          <input
            value={name}
            maxLength={WORKFLOW_MAX_NAME}
            onChange={(event) => {
              markDirty();
              setName(event.target.value);
            }}
          />
        </label>
        <label>
          Description
          <input
            value={description}
            maxLength={WORKFLOW_MAX_DESCRIPTION}
            onChange={(event) => {
              markDirty();
              setDescription(event.target.value);
            }}
          />
        </label>
        <InputsEditor
          inputs={program.inputs}
          onChange={(inputs) => {
            markDirty();
            setProgram({ ...program, inputs });
          }}
        />
      </details>
      <BlockEditor
        blocks={asBlocks(program.blocks)}
        program={draft}
        catalogue={catalogue}
        errors={displayErrors}
        focusIssuePath={focusIssuePath}
        onBlocks={(blocks) => {
          markDirty();
          setServerErrors([]);
          setFocusIssuePath(null);
          setProgram({ ...program, blocks });
        }}
      />
      {displayErrors.length > 0 ? (
        <div className="banner banner-error" role="alert">
          <p>Validation</p>
          <ul>
            {displayErrors.map((issue) => (
              <li key={`${issue.path}:${issue.code}:${issue.message}`}>
                <button type="button" className="workflow-issue-link" onClick={() => setFocusIssuePath(issue.path || null)}>
                  {issue.path || "program"}: {issue.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <details className="workflow-settings">
        <summary>More actions</summary>
        <div className="row">
          <button type="button" disabled={busy || saving} onClick={() => void patchFlags({ enabled: !definition.enabled })}>
            {definition.enabled ? "Disable" : "Enable"}
          </button>
          <button
            type="button"
            disabled={busy || saving}
            onClick={() => {
              if (busy || saving) return;
              if (!confirmLeave()) return;
              setBusy(true);
              void duplicateWorkflow(definition.id)
                .then((copy) => navigate(`/workflows/${copy.id}`))
                .catch((caught) => setError(caught instanceof Error ? caught.message : "Duplicate failed."))
                .finally(() => setBusy(false));
            }}
          >
            Duplicate
          </button>
          <button type="button" disabled={busy || saving} onClick={() => void patchFlags({ archived: !definition.archived })}>
            {definition.archived ? "Unarchive" : "Archive"}
          </button>
          <button
            type="button"
            disabled={busy || saving}
            onClick={() => {
              if (busy || saving) return;
              if (!window.confirm("Delete this workflow? This cannot be undone.")) return;
              setBusy(true);
              void deleteWorkflow(definition.id)
                .then(() => navigate("/workflows"))
                .catch((caught) => setError(caught instanceof Error ? caught.message : "Delete failed."))
                .finally(() => setBusy(false));
            }}
          >
            Delete
          </button>
        </div>
      </details>
      <details className="workflow-settings workflow-json">
        <summary>Advanced JSON</summary>
        <textarea
          className="workflow-json-editor"
          value={jsonText}
          spellCheck={false}
          onChange={(event) => {
            jsonDirtyRef.current = true;
            dirtyRef.current = true;
            setDirty(true);
            setJsonText(event.target.value);
          }}
        />
        <div className="row">
          <button
            type="button"
            onClick={() => {
              try {
                const parsed: unknown = JSON.parse(jsonText);
                const next = asProgram(parsed, name);
                markDirty();
                setProgram(next);
                if (typeof next.name === "string") setName(next.name);
                if (typeof next.description === "string") setDescription(next.description);
                setError(null);
              } catch {
                setError("JSON could not be parsed.");
              }
            }}
          >
            Apply JSON
          </button>
        </div>
      </details>
      <div className="row">
        <button
          type="button"
          disabled={!definition.saved}
          onClick={() => {
            void exportWorkflow(definition.id)
              .then((exported) => {
                jsonDirtyRef.current = true;
                setJsonText(JSON.stringify(exported.program, null, 2));
                downloadJson(`${definition.name || "workflow"}.json`, exported.program);
                setNotice("Exported the workflow.");
              })
              .catch((caught) => setError(caught instanceof Error ? caught.message : "Export failed."));
          }}
        >
          Export
        </button>
      </div>
    </section>
  );
}

function InputsEditor({ inputs, onChange }: { inputs: WorkflowInput[]; onChange: (next: WorkflowInput[]) => void }) {
  return (
    <section>
      <h2>Inputs</h2>
      {inputs.map((input, index) => (
        <fieldset key={`${input.name}-${index}`} className="workflow-fieldset">
          <legend>Input {index + 1}</legend>
          <label>
            Name
            <input
              value={input.name}
              onChange={(event) => onChange(inputs.map((item, itemIndex) => (itemIndex === index ? { ...item, name: event.target.value } : item)))}
            />
          </label>
          <label>
            Type
            <select
              value={input.type}
              onChange={(event) =>
                onChange(inputs.map((item, itemIndex) => (itemIndex === index ? { ...item, type: event.target.value as WorkflowInput["type"] } : item)))
              }
            >
              <option value="string">string</option>
              <option value="bool">bool</option>
              <option value="number">number</option>
              <option value="array">array</option>
              <option value="object">object</option>
            </select>
          </label>
          <label className="choice">
            <input
              type="checkbox"
              checked={input.required}
              onChange={(event) => onChange(inputs.map((item, itemIndex) => (itemIndex === index ? { ...item, required: event.target.checked } : item)))}
            />
            Required
          </label>
          <label>
            Default
            <input
              value={input.default === undefined ? "" : typeof input.default === "string" ? input.default : JSON.stringify(input.default)}
              onChange={(event) => {
                const raw = event.target.value;
                onChange(
                  inputs.map((item, itemIndex) => {
                    if (itemIndex !== index) return item;
                    if (raw === "") {
                      const next = { ...item };
                      delete next.default;
                      return next;
                    }
                    if (item.type === "bool") return { ...item, default: raw === "true" };
                    if (item.type === "number") return { ...item, default: Number(raw) };
                    if (item.type === "array" || item.type === "object") {
                      try {
                        return { ...item, default: JSON.parse(raw) as unknown };
                      } catch {
                        return { ...item, default: raw };
                      }
                    }
                    return { ...item, default: raw };
                  }),
                );
              }}
            />
          </label>
          <button type="button" onClick={() => onChange(inputs.filter((_, itemIndex) => itemIndex !== index))}>
            Remove input
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        disabled={inputs.length >= WORKFLOW_MAX_INPUTS}
        onClick={() => onChange([...inputs, { name: `input${inputs.length + 1}`, type: "string", required: false }])}
      >
        Add input
      </button>
    </section>
  );
}
