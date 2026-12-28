import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  WORKFLOW_MAX_DESCRIPTION,
  WORKFLOW_MAX_INPUTS,
  WORKFLOW_MAX_NAME,
  countWorkflowBlocks,
  previewWorkflowProgram,
  validateSampleInputs,
  validateWorkflowProgram,
  type CapabilityCatalogue,
  type WorkflowDefinition,
  type WorkflowInput,
  type WorkflowIssue,
  type WorkflowPreview,
  type WorkflowPreviewStep,
  type WorkflowProgram,
  type WorkflowRunRecord,
  type WorkflowVersionRecord,
} from "@agentator/contracts";
import {
  deleteWorkflow,
  duplicateWorkflow,
  exportWorkflow,
  fetchCapabilities,
  fetchChanges,
  fetchWorkflow,
  fetchWorkflowRuns,
  fetchWorkflowVersion,
  patchWorkflow,
  validateWorkflow,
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

function PreviewSteps({ steps }: { steps: WorkflowPreviewStep[] }) {
  return (
    <ol>
      {steps.map((step) => (
        <li key={step.path}>
          {step.type} · {step.label}
          {step.estimate ? " · estimate" : ""}
          {step.iterations != null ? ` · ${step.iterations} items` : ""}
          {step.note ? ` · ${step.note}` : ""}
          {step.children && step.children.length > 0 ? <PreviewSteps steps={step.children} /> : null}
        </li>
      ))}
    </ol>
  );
}

export function WorkflowEditorPage() {
  const { workflowId } = useParams();
  const navigate = useNavigate();
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [program, setProgram] = useState<WorkflowProgram>(asProgram(null, "Untitled workflow"));
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [viewing, setViewing] = useState<WorkflowVersionRecord | null>(null);
  const [jsonText, setJsonText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [serverErrors, setServerErrors] = useState<WorkflowIssue[]>([]);
  const [sampleText, setSampleText] = useState("{}");
  const [sampleResultText, setSampleResultText] = useState("{}");
  const [preview, setPreview] = useState<WorkflowPreview | null>(null);
  const [exportVersion, setExportVersion] = useState(1);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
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
    return window.confirm("Discard unsaved draft changes?");
  }

  const draft = useMemo(() => programWithMeta(program, name, description), [program, name, description]);
  const catalogueOptions = useMemo(
    () => ({
      modes: catalogue?.modes.map((item) => item.id),
      models: catalogue?.models.map((item) => item.id),
      speedExposed: catalogue?.speedExposed ?? false,
      effortExposed: catalogue?.effortExposed ?? false,
    }),
    [catalogue],
  );
  const validation = useMemo(() => validateWorkflowProgram(draft, catalogueOptions), [draft, catalogueOptions]);
  const publishValidation = useMemo(() => validateWorkflowProgram(draft, { ...catalogueOptions, publish: true }), [draft, catalogueOptions]);
  const displayErrors = serverErrors.length > 0 ? serverErrors : validation.errors;
  const draftBlockCount = countWorkflowBlocks(program.blocks);
  const draftInputCount = Array.isArray(program.inputs) ? program.inputs.length : 0;

  async function load(id: string) {
    const loaded = await fetchWorkflow(id);
    setDefinition(loaded);
    setName(loaded.name);
    setDescription(loaded.description ?? "");
    const nextProgram = asProgram(loaded.draft, loaded.name);
    setProgram(nextProgram);
    dirtyRef.current = false;
    jsonDirtyRef.current = false;
    setDirty(false);
    setJsonText(JSON.stringify(programWithMeta(nextProgram, loaded.name, loaded.description ?? ""), null, 2));
    const history: WorkflowVersionRecord[] = [];
    for (let version = 1; version <= loaded.currentVersion; version += 1) {
      history.push(await fetchWorkflowVersion(id, version));
    }
    setVersions(history);
    if (loaded.currentVersion > 0) setExportVersion(loaded.currentVersion);
    setRuns(await fetchWorkflowRuns(id).catch(() => []));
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

  async function save(publish = false) {
    if (!definition || saving) return;
    setSaving(true);
    try {
      const updated = await patchWorkflow(definition.id, {
        expectedRevision: definition.revision,
        name: name.trim(),
        description: description.trim() === "" ? null : description.trim(),
        draft: cleanProgram(draft),
        publish,
      });
      setDefinition(updated);
      setNotice(publish ? `Published version ${updated.currentVersion}.` : "Draft saved.");
      setError(null);
      setServerErrors([]);
      await load(updated.id);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      const details = (caught as Error & { details?: { errors?: WorkflowIssue[] } }).details;
      if (Array.isArray(details?.errors)) setServerErrors(details.errors);
      setError(status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  function parsedObject(text: string): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async function runValidate(publish = false) {
    const samples = parsedObject(sampleText);
    const results = parsedObject(sampleResultText);
    if (samples === null) {
      setError("Sample inputs must be a JSON object.");
      return;
    }
    if (results === null) {
      setError("Sample results must be a JSON object.");
      return;
    }
    const sampleErrors = validateSampleInputs(draft, samples);
    try {
      const report = await validateWorkflow({
        program: cleanProgram(draft),
        publish,
        sampleInputs: samples,
        sampleResults: results,
      });
      setServerErrors(report.errors);
      setPreview(report.preview ?? previewWorkflowProgram(draft, samples, results));
      setError(report.valid && sampleErrors.length === 0 ? null : "Server validation found errors.");
      setNotice(report.valid ? "Server validation passed. Preview is not a run." : null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Validation failed.");
    }
  }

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
            {description.trim() === "" ? "User-created workflow" : description} · {dirty ? "Draft changes" : "Draft saved"}
          </p>
        </div>
        <div className="row">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => document.getElementById("workflow-preview")?.scrollIntoView({ block: "start" })}
          >
            Preview
          </button>
          <button type="button" className="btn-primary" onClick={() => void save(false)} disabled={saving || busy}>
            Save draft
          </button>
          <button type="button" onClick={() => void save(true)} disabled={saving || busy || !publishValidation.ok}>
            Publish
          </button>
        </div>
      </header>
      <p>
        Revision {definition.revision} · published version {definition.currentVersion} · {definition.enabled ? "enabled" : "disabled"} ·{" "}
        {definition.archived ? "archived" : "active"}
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
      <p>
        Draft summary: {draftBlockCount} blocks, {draftInputCount} inputs.{" "}
        {publishValidation.ok ? "Ready to publish." : "Publish is blocked until validation errors are fixed."}
      </p>
      {displayErrors.length > 0 ? (
        <div className="banner banner-error" role="alert">
          <p>Draft validation</p>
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
      ) : (
        <p>Draft structure is valid.</p>
      )}
      <section className="stack" id="workflow-preview">
        <h2>Dry-run preview</h2>
        <p>Preview walks the static block tree. Unknown loop totals are labeled estimates. It does not start a run, call the native agent, or invent a progress percentage.</p>
        <label>
          Sample inputs JSON
          <textarea value={sampleText} onChange={(event) => setSampleText(event.target.value)} />
        </label>
        <label>
          Sample results JSON
          <textarea value={sampleResultText} onChange={(event) => setSampleResultText(event.target.value)} />
        </label>
        <div className="row">
          <button type="button" onClick={() => void runValidate(false)}>
            Validate draft
          </button>
          <button type="button" onClick={() => void runValidate(true)}>
            Validate for publish
          </button>
        </div>
        {preview ? (
          <div>
            <p>
              {preview.blockCount} blocks.{" "}
              {preview.estimate
                ? (preview.estimateLabel ?? "Dynamic totals are estimates until loop lengths are known.")
                : `Prompt total: ${preview.promptCount ?? 0}.`}
            </p>
            <PreviewSteps steps={preview.steps} />
          </div>
        ) : null}
      </section>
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
          {definition.currentVersion === 0 ? (
            <button
              type="button"
              disabled={busy || saving}
              onClick={() => {
                if (busy || saving) return;
                if (!window.confirm("Delete this unused draft? This cannot be undone.")) return;
                setBusy(true);
                void deleteWorkflow(definition.id)
                  .then(() => navigate("/workflows"))
                  .catch((caught) => setError(caught instanceof Error ? caught.message : "Delete failed."))
                  .finally(() => setBusy(false));
              }}
            >
              Delete unused draft
            </button>
          ) : (
            <p>Published workflows are archived instead of deleted so historical versions stay available.</p>
          )}
        </div>
      </details>
      <section>
        <h2>Run history</h2>
        <p>Historical runs keep the pinned published version. Editing or publishing a later version does not rewrite an existing run.</p>
        {runs.length === 0 ? <p>No runs yet.</p> : null}
        <ul className="device-list">
          {runs.map((item) => (
            <li key={item.id}>
              <p>
                {item.status} · pinned version {item.version} · {item.createdAt}
              </p>
              <Link to={`/conversation/${item.sessionId}`}>Open conversation</Link>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Version history</h2>
        {versions.length === 0 ? <p>No published versions yet.</p> : null}
        <ul className="device-list">
          {versions.map((item) => (
            <li key={item.version}>
              <p>
                Version {item.version} · {item.createdAt}
              </p>
              <button type="button" onClick={() => setViewing(item)}>
                Open read-only version {item.version}
              </button>
            </li>
          ))}
        </ul>
        {viewing ? (
          <div className="stack">
            <h3>Read-only version {viewing.version}</h3>
            <p>Published program. This view cannot be edited.</p>
            <BlockEditor
              blocks={asBlocks(viewing.program.blocks)}
              program={viewing.program}
              catalogue={catalogue}
              readOnly
              onBlocks={() => undefined}
            />
            <details>
              <summary>Published JSON</summary>
              <pre className="plan-preview">{JSON.stringify(viewing.program, null, 2)}</pre>
            </details>
          </div>
        ) : null}
      </section>
      <details>
        <summary>Advanced JSON</summary>
        <label>
          Draft JSON
          <textarea
            value={jsonText}
            onChange={(event) => {
              jsonDirtyRef.current = true;
              dirtyRef.current = true;
              setDirty(true);
              setJsonText(event.target.value);
            }}
          />
        </label>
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
              setError("Draft JSON could not be parsed.");
            }
          }}
        >
          Apply JSON to draft
        </button>
      </details>
      <div className="row">
        <button
          type="button"
          onClick={() => {
            void exportWorkflow(definition.id, "draft")
              .then((exported) => {
                jsonDirtyRef.current = true;
                setJsonText(JSON.stringify(exported.program, null, 2));
                downloadJson(`${definition.name || "workflow"}-draft.json`, exported.program);
                setNotice("Exported the current draft.");
              })
              .catch((caught) => setError(caught instanceof Error ? caught.message : "Export failed."));
          }}
        >
          Export draft
        </button>
        {definition.currentVersion > 0 ? (
          <>
            <label>
              Published version
              <select value={exportVersion} onChange={(event) => setExportVersion(Number(event.target.value))}>
                {versions.map((item) => (
                  <option key={item.version} value={item.version}>
                    Version {item.version}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => {
                void exportWorkflow(definition.id, "version", exportVersion)
                  .then((exported) => {
                    jsonDirtyRef.current = true;
                    setJsonText(JSON.stringify(exported.program, null, 2));
                    downloadJson(`${definition.name || "workflow"}-v${exportVersion}.json`, exported.program);
                    setNotice(`Exported published version ${exportVersion}.`);
                  })
                  .catch((caught) => setError(caught instanceof Error ? caught.message : "Export failed."));
              }}
            >
              Export published version
            </button>
          </>
        ) : null}
      </div>
      <p>Published executable workflows can start from the composer. Nested loop and condition controls are available in the builder.</p>
    </section>
  );
}

function InputsEditor({ inputs, onChange }: { inputs: WorkflowInput[]; onChange: (next: WorkflowInput[]) => void }) {
  return (
    <section>
      <h2>Inputs</h2>
      <p>Declared inputs appear in the composer parameter form. Defaults are shown when the workflow is selected.</p>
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
