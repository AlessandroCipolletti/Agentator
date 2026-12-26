import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  validateWorkflowProgram,
  type CapabilityCatalogue,
  type WorkflowDefinition,
  type WorkflowInput,
  type WorkflowProgram,
  type WorkflowVersionRecord,
} from "@agentator/contracts";
import {
  deleteWorkflow,
  duplicateWorkflow,
  exportWorkflow,
  fetchCapabilities,
  fetchChanges,
  fetchWorkflow,
  fetchWorkflowVersion,
  patchWorkflow,
} from "../../api/client";
import { BlockEditor } from "./BlockEditor";
import { asProgram, programWithMeta } from "./program";
import { asBlocks } from "./tree";

function cleanProgram(program: WorkflowProgram): WorkflowProgram {
  return JSON.parse(JSON.stringify(program)) as WorkflowProgram;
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
  const dirtyRef = useRef(false);
  const cursorRef = useRef(0);

  const draft = useMemo(() => programWithMeta(program, name, description), [program, name, description]);
  const validation = useMemo(() => validateWorkflowProgram(draft), [draft]);
  const publishValidation = useMemo(() => validateWorkflowProgram(draft, { publish: true }), [draft]);

  async function load(id: string) {
    const loaded = await fetchWorkflow(id);
    setDefinition(loaded);
    setName(loaded.name);
    setDescription(loaded.description ?? "");
    const nextProgram = asProgram(loaded.draft, loaded.name);
    setProgram(nextProgram);
    dirtyRef.current = false;
    setJsonText(JSON.stringify(programWithMeta(nextProgram, loaded.name, loaded.description ?? ""), null, 2));
    const history: WorkflowVersionRecord[] = [];
    for (let version = 1; version <= loaded.currentVersion; version += 1) {
      history.push(await fetchWorkflowVersion(id, version));
    }
    setVersions(history);
  }

  useEffect(() => {
    void fetchCapabilities().then(setCatalogue).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!workflowId) return;
    void load(workflowId).catch(() => setError("Workflow could not be loaded."));
    const timer = window.setInterval(() => {
      if (document.hidden) return;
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
      await load(updated.id);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      setError(status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  async function patchFlags(body: Record<string, unknown>) {
    if (!definition) return;
    try {
      const updated = await patchWorkflow(definition.id, { expectedRevision: definition.revision, ...body });
      setDefinition(updated);
      setError(null);
      await load(updated.id);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      setError(status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Update failed.");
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
    <section className="stack workflow-stack">
      <p>
        <Link to="/workflows">Back to workflows</Link>
      </p>
      <h1>{definition.name}</h1>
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
      <label>
        Name
        <input
          value={name}
          onChange={(event) => {
            dirtyRef.current = true;
            setName(event.target.value);
          }}
        />
      </label>
      <label>
        Description
        <input
          value={description}
          onChange={(event) => {
            dirtyRef.current = true;
            setDescription(event.target.value);
          }}
        />
      </label>
      <InputsEditor
        inputs={program.inputs}
        onChange={(inputs) => {
          dirtyRef.current = true;
          setProgram({ ...program, inputs });
        }}
      />
      <BlockEditor
        blocks={asBlocks(program.blocks)}
        program={draft}
        catalogue={catalogue}
        onBlocks={(blocks) => {
          dirtyRef.current = true;
          setProgram({ ...program, blocks });
        }}
      />
      {validation.errors.length > 0 ? (
        <div className="banner banner-error" role="alert">
          <p>Draft validation</p>
          <ul>
            {validation.errors.map((issue) => (
              <li key={`${issue.path}:${issue.code}:${issue.message}`}>
                {issue.path || "program"}: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p>Draft structure is valid.</p>
      )}
      <div className="row">
        <button type="button" onClick={() => void save(false)} disabled={saving}>
          Save draft
        </button>
        <button type="button" onClick={() => void save(true)} disabled={saving || !publishValidation.ok}>
          Publish
        </button>
        <button type="button" onClick={() => void patchFlags({ enabled: !definition.enabled })}>
          {definition.enabled ? "Disable" : "Enable"}
        </button>
        <button
          type="button"
          onClick={() => {
            void duplicateWorkflow(definition.id)
              .then((copy) => navigate(`/workflows/${copy.id}`))
              .catch((caught) => setError(caught instanceof Error ? caught.message : "Duplicate failed."));
          }}
        >
          Duplicate
        </button>
        <button type="button" onClick={() => void patchFlags({ archived: !definition.archived })}>
          {definition.archived ? "Unarchive" : "Archive"}
        </button>
        {definition.currentVersion === 0 ? (
          <button
            type="button"
            onClick={() => {
              void deleteWorkflow(definition.id)
                .then(() => navigate("/workflows"))
                .catch((caught) => setError(caught instanceof Error ? caught.message : "Delete failed."));
            }}
          >
            Delete unused draft
          </button>
        ) : (
          <p>Published workflows are archived instead of deleted so historical versions stay available.</p>
        )}
      </div>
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
          <div>
            <h3>Read-only version {viewing.version}</h3>
            <pre className="plan-preview">{JSON.stringify(viewing.program, null, 2)}</pre>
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
              dirtyRef.current = true;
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
              dirtyRef.current = true;
              setProgram(next);
              if (typeof next.name === "string") setName(next.name);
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
                setJsonText(JSON.stringify(exported.program, null, 2));
                setNotice("Exported the current draft.");
              })
              .catch((caught) => setError(caught instanceof Error ? caught.message : "Export failed."));
          }}
        >
          Export draft
        </button>
      </div>
      <p>Run history stays empty until workflow execution exists.</p>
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
        onClick={() => onChange([...inputs, { name: `input${inputs.length + 1}`, type: "string", required: false }])}
      >
        Add input
      </button>
    </section>
  );
}
