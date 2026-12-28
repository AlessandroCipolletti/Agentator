import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  previewWorkflowProgram,
  validateSampleInputs,
  validateWorkflowProgram,
  type CapabilityCatalogue,
  type WorkflowDefinition,
  type WorkflowIssue,
  type WorkflowPreview,
  type WorkflowProgram,
} from "@agentator/contracts";
import { fetchCapabilities, fetchChanges, fetchWorkflow, patchWorkflow, validateWorkflow } from "../../api/client";
import { defaultParamValues, encodeWorkflowInputs, publishedInputs, validateWorkflowParams } from "./params";
import { asProgram, programWithMeta } from "./program";
import { previewTableRows, previewTotalLabel } from "./previewRows";

function cleanProgram(program: WorkflowProgram): WorkflowProgram {
  return JSON.parse(JSON.stringify(program)) as WorkflowProgram;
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

export function WorkflowPreviewPage() {
  const { workflowId } = useParams();
  const navigate = useNavigate();
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(null);
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [userPrompt, setUserPrompt] = useState("");
  const [sampleText, setSampleText] = useState("{}");
  const [sampleResultText, setSampleResultText] = useState("{}");
  const [preview, setPreview] = useState<WorkflowPreview | null>(null);
  const [errors, setErrors] = useState<WorkflowIssue[]>([]);
  const [valid, setValid] = useState<boolean | null>(null);
  const [publishReady, setPublishReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const loadGenRef = useRef(0);

  const program = useMemo(
    () => (definition ? programWithMeta(asProgram(definition.draft, definition.name), definition.name, definition.description ?? "") : asProgram(null, "Untitled workflow")),
    [definition],
  );
  const inputs = publishedInputs(program);
  const catalogueOptions = useMemo(
    () => ({
      modes: catalogue?.modes.map((item) => item.id),
      models: catalogue?.models.map((item) => item.id),
      speedExposed: catalogue?.speedExposed ?? false,
      effortExposed: catalogue?.effortExposed ?? false,
    }),
    [catalogue],
  );
  const rows = preview ? previewTableRows(preview, program, valid !== false) : [];

  useEffect(() => {
    void fetchCapabilities().then(setCatalogue).catch(() => undefined);
  }, []);

  async function loadDraft(id: string, gen: number, resetSamples: boolean) {
    const loaded = await fetchWorkflow(id);
    if (gen !== loadGenRef.current) return;
    setDefinition(loaded);
    const next = asProgram(loaded.draft, loaded.name);
    if (resetSamples) {
      const defaults = defaultParamValues(publishedInputs(next));
      setParamValues(defaults);
      let samples: Record<string, unknown> = {};
      try {
        samples = encodeWorkflowInputs(publishedInputs(next), defaults);
      } catch {
        samples = {};
      }
      setPreview(previewWorkflowProgram(next, samples));
    }
    setPublishReady(false);
    setReady(true);
  }

  useEffect(() => {
    if (!workflowId) return;
    const gen = ++loadGenRef.current;
    setReady(false);
    cursorReadyRef.current = false;
    void loadDraft(workflowId, gen, true).catch(() => {
      if (gen === loadGenRef.current) setError("Workflow could not be loaded.");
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
          const touched = changes.items.some((item) => item.entityType === "workflow" && item.entityId === workflowId);
          if (!touched && !changes.resyncRequired) return undefined;
          return loadDraft(workflowId, loadGenRef.current, false);
        })
        .catch(() => undefined);
    }, 2500);
    return () => {
      loadGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [workflowId]);

  useEffect(() => {
    if (!ready || !definition) return;
    void runValidate(false);
  }, [ready, definition?.id, definition?.revision]);

  function sampleInputs(): Record<string, unknown> | null {
    const extra = parsedObject(sampleText);
    if (extra === null) return null;
    const issues = validateWorkflowParams(inputs, paramValues);
    if (issues.length > 0) return null;
    const encoded = encodeWorkflowInputs(inputs, paramValues);
    return {
      ...extra,
      ...encoded,
      ...(userPrompt.trim() === "" ? {} : { userPrompt: userPrompt.trim() }),
    };
  }

  async function runValidate(publish = false) {
    if (!definition || busy) return;
    const samples = sampleInputs();
    const results = parsedObject(sampleResultText);
    if (samples === null) {
      setValid(null);
      setPublishReady(false);
      setError(validateWorkflowParams(inputs, paramValues)[0]?.message ?? "Sample inputs must be a JSON object.");
      return;
    }
    if (results === null) {
      setError("Sample results must be a JSON object.");
      return;
    }
    setBusy(true);
    try {
      const sampleErrors = validateSampleInputs(program, samples);
      const report = await validateWorkflow({
        program: cleanProgram(program),
        publish,
        sampleInputs: samples,
        sampleResults: results,
      });
      setErrors([...report.errors, ...sampleErrors]);
      setPreview(report.preview ?? previewWorkflowProgram(program, samples, results));
      setValid(report.valid && sampleErrors.length === 0);
      if (publish) setPublishReady(report.valid && sampleErrors.length === 0);
      else setPublishReady(false);
      setError(report.valid && sampleErrors.length === 0 ? null : "Server validation found errors.");
      setNotice(report.valid ? "Server validation passed. Preview is not a run." : null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Validation failed.");
    } finally {
      setBusy(false);
    }
  }

  async function publishVersion() {
    if (!definition || busy || !publishReady) return;
    const local = validateWorkflowProgram(program, { ...catalogueOptions, publish: true });
    if (!local.ok) {
      setErrors(local.errors);
      setError("Publish is blocked until validation errors are fixed.");
      return;
    }
    const samples = sampleInputs();
    const results = parsedObject(sampleResultText);
    if (samples === null || results === null) {
      setPublishReady(false);
      setError("Publish needs the current sample inputs to pass validation again.");
      return;
    }
    setBusy(true);
    try {
      const report = await validateWorkflow({
        program: cleanProgram(program),
        publish: true,
        sampleInputs: samples,
        sampleResults: results,
      });
      if (!report.valid) {
        setErrors(report.errors);
        setPublishReady(false);
        setValid(false);
        setError("Publish is blocked until publish validation succeeds.");
        setBusy(false);
        return;
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Publish validation failed.");
      setBusy(false);
      return;
    }
    try {
      const updated = await patchWorkflow(definition.id, {
        expectedRevision: definition.revision,
        name: definition.name,
        description: definition.description,
        draft: cleanProgram(program),
        publish: true,
      });
      setDefinition(updated);
      setNotice(`Published version ${updated.currentVersion}.`);
      setError(null);
      navigate(`/workflows/${updated.id}/history`);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      const details = (caught as Error & { details?: { errors?: WorkflowIssue[] } }).details;
      if (Array.isArray(details?.errors)) setErrors(details.errors);
      setError(status === 409 ? "This workflow changed on another client. Reload before publishing." : caught instanceof Error ? caught.message : "Publish failed.");
    } finally {
      setBusy(false);
    }
  }

  if (!workflowId) {
    return (
      <section>
        <h1>Preview workflow</h1>
        <p>Choose a workflow from the list.</p>
      </section>
    );
  }

  if (!definition) {
    return (
      <section aria-busy="true">
        <h1>Preview workflow</h1>
        <p>{error ?? "Loading workflow…"}</p>
      </section>
    );
  }

  return (
    <section className="workflow-preview-page">
      <p className="workflow-breadcrumb">
        <Link to="/workflows">Workflows</Link>
        <span>/</span>
        <Link to={`/workflows/${definition.id}`}>{definition.name}</Link>
        <span>/</span>
        <span>Preview</span>
      </p>
      <header className="workspace-hero">
        <div>
          <h1>Preview workflow</h1>
          <p className="workspace-subtitle">Validate the definition and inspect generated prompt order.</p>
        </div>
        <div className="row">
          <Link to={`/workflows/${definition.id}`} className="btn-secondary">
            Edit workflow
          </Link>
          <Link to={`/workflows/${definition.id}/history`} className="btn-secondary">
            History
          </Link>
          <button type="button" className="btn-primary" disabled={busy || !publishReady} onClick={() => void publishVersion()}>
            Publish version
          </button>
        </div>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {valid === true ? (
        <div className="notice" role="status">
          Validation passed. Loops, variable references and native modes are valid. Preview is not a run.
        </div>
      ) : null}
      {valid === false ? (
        <div className="banner banner-error" role="alert">
          <p>Validation found errors. Preview is not a run.</p>
          <ul>
            {errors.map((issue) => (
              <li key={`${issue.path}:${issue.code}:${issue.message}`}>
                {issue.path || "program"}: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notice && valid === true ? <p>{notice}</p> : null}
      <div className="workflow-preview-layout">
        <section>
          <h2>Execution preview</h2>
          <p>Loop rows stay grouped. Grouped work still executes inside the loop at the correct interval. Unknown totals stay unknown.</p>
          {rows.length === 0 ? <p>{preview ? "This draft has no preview steps." : "Validate to inspect generated prompt order."}</p> : null}
          {rows.length > 0 ? (
            <div className="table-wrap workflow-table-wrap">
              <table className="table workflow-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Prompt</th>
                    <th>Mode</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <td>{row.order}</td>
                      <td className={row.depth > 0 ? "workflow-preview-nested" : undefined}>{row.prompt}</td>
                      <td>{row.mode}</td>
                      <td>
                        <span className={row.status === "Ready" ? "pill ok" : row.status === "Blocked" ? "pill err" : "pill"}>{row.status}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
        <aside className="workflow-sample-panel">
          <h2>Sample inputs</h2>
          <label>
            Initial prompt
            <textarea
              value={userPrompt}
              onChange={(event) => {
                setPublishReady(false);
                setUserPrompt(event.target.value);
              }}
            />
          </label>
          {inputs.map((input) => (
            <label key={input.name}>
              {input.name}
              {input.type === "bool" ? (
                <select
                  value={paramValues[input.name] ?? "false"}
                  onChange={(event) => {
                    setPublishReady(false);
                    setParamValues((current) => ({ ...current, [input.name]: event.target.value }));
                  }}
                >
                  <option value="false">false</option>
                  <option value="true">true</option>
                </select>
              ) : input.type === "array" || input.type === "object" ? (
                <textarea
                  value={paramValues[input.name] ?? ""}
                  onChange={(event) => {
                    setPublishReady(false);
                    setParamValues((current) => ({ ...current, [input.name]: event.target.value }));
                  }}
                />
              ) : (
                <input
                  value={paramValues[input.name] ?? ""}
                  onChange={(event) => {
                    setPublishReady(false);
                    setParamValues((current) => ({ ...current, [input.name]: event.target.value }));
                  }}
                />
              )}
            </label>
          ))}
          <p className="workflow-estimate">{previewTotalLabel(preview)}</p>
          {preview?.estimateLabel ? <p className="muted-copy">{preview.estimateLabel}</p> : null}
          <p className="muted-copy">Unknown loop totals stay unknown. No progress percentage is invented. Preview uses the saved draft.</p>
          <details>
            <summary>Advanced sample JSON</summary>
            <label>
              Sample inputs JSON
              <textarea
                value={sampleText}
                onChange={(event) => {
                  setPublishReady(false);
                  setSampleText(event.target.value);
                }}
              />
            </label>
            <label>
              Sample results JSON
              <textarea
                value={sampleResultText}
                onChange={(event) => {
                  setPublishReady(false);
                  setSampleResultText(event.target.value);
                }}
              />
            </label>
          </details>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => void runValidate(false)}>
              Validate draft
            </button>
            <button type="button" disabled={busy} onClick={() => void runValidate(true)}>
              Validate for publish
            </button>
          </div>
        </aside>
      </div>
    </section>
  );
}
