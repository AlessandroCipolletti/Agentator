import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Loader2, X } from "lucide-react";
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
import { asProgram, parseWorkflowEditorJson, programWithMeta } from "./program";
import { asBlocks, syncWorkflowBlockLabels } from "./tree";

function cleanProgram(program: WorkflowProgram): WorkflowProgram {
  const cloned = JSON.parse(JSON.stringify(program)) as WorkflowProgram;
  cloned.blocks = syncWorkflowBlockLabels(cloned.blocks);
  return cloned;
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
  const [serverErrors, setServerErrors] = useState<WorkflowIssue[]>([]);
  const dirtyRef = useRef(false);
  const jsonDirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveAgainRef = useRef(false);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [jsonStatus, setJsonStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [focusIssuePath, setFocusIssuePath] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  const [inputModal, setInputModal] = useState<null | { mode: "add" } | { mode: "edit"; index: number }>(null);
  const [inputDraft, setInputDraft] = useState<InputDraft>(emptyInputDraft());
  const [inputModalError, setInputModalError] = useState<string | null>(null);
  const nameFieldRef = useRef<HTMLInputElement>(null);
  const descriptionFieldRef = useRef<HTMLInputElement>(null);
  const inputNameRef = useRef<HTMLInputElement>(null);

  function markDirty() {
    dirtyRef.current = true;
    jsonDirtyRef.current = false;
    setDirty(true);
  }

  function confirmLeave() {
    if (!dirtyRef.current) return true;
    return window.confirm("Discard unsaved changes?");
  }

  const draft = useMemo(() => {
    const meta = programWithMeta(program, name, description);
    return { ...meta, blocks: syncWorkflowBlockLabels(meta.blocks) };
  }, [program, name, description]);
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
  const draftRef = useRef(draft);
  const definitionRef = useRef(definition);
  const nameRef = useRef(name);
  const descriptionRef = useRef(description);
  const catalogueOptionsRef = useRef(catalogueOptions);
  draftRef.current = draft;
  definitionRef.current = definition;
  nameRef.current = name;
  descriptionRef.current = description;
  catalogueOptionsRef.current = catalogueOptions;
  async function load(id: string) {
    const loaded = await fetchWorkflow(id);
    setDefinition(loaded);
    setName(loaded.name);
    setDescription(loaded.description ?? "");
    const nextProgram = asProgram(loaded.program, loaded.name);
    setProgram(nextProgram);
    dirtyRef.current = false;
    jsonDirtyRef.current = false;
    setDirty(false);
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
          if (dirtyRef.current || savingRef.current || jsonDirtyRef.current) {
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

  async function persist(programOverride?: WorkflowProgram) {
    const current = definitionRef.current;
    if (!current) {
      console.info("[workflow-editor] save skipped", { reason: "missing-definition" });
      return;
    }
    if (savingRef.current) {
      saveAgainRef.current = true;
      console.info("[workflow-editor] save deferred", { reason: "already-saving", workflowId: current.id });
      return;
    }
    const programToSave = cleanProgram(programOverride ?? draftRef.current);
    const savedFingerprint = JSON.stringify({
      name: nameRef.current.trim(),
      description: descriptionRef.current.trim(),
      program: programToSave,
    });
    const saveValidation = validateWorkflowProgram(programToSave, { ...catalogueOptionsRef.current, publish: true });
    if (!saveValidation.ok) {
      console.info("[workflow-editor] save skipped", {
        reason: "invalid",
        workflowId: current.id,
        errors: saveValidation.errors,
      });
      setServerErrors(saveValidation.errors);
      setError("Workflow was not saved because validation failed.");
      setJsonStatus("Workflow was not saved because validation failed.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    console.info("[workflow-editor] save start", {
      workflowId: current.id,
      expectedRevision: current.revision,
      blocks: programToSave.blocks.length,
    });
    try {
      const updated = await patchWorkflow(current.id, {
        expectedRevision: current.revision,
        name: nameRef.current.trim(),
        description: descriptionRef.current.trim() === "" ? null : descriptionRef.current.trim(),
        program: programToSave,
      });
      definitionRef.current = updated;
      setDefinition(updated);
      const latestFingerprint = JSON.stringify({
        name: nameRef.current.trim(),
        description: descriptionRef.current.trim(),
        program: cleanProgram(draftRef.current),
      });
      const unchanged = latestFingerprint === savedFingerprint;
      dirtyRef.current = !unchanged;
      setDirty(!unchanged);
      if (unchanged && updated.program) {
        const savedProgram = asProgram(updated.program, updated.name);
        setProgram(savedProgram);
        if (!jsonDirtyRef.current) {
          setJsonText(JSON.stringify(programWithMeta(savedProgram, updated.name, updated.description ?? ""), null, 2));
        }
      } else if (!unchanged) {
        saveAgainRef.current = true;
      }
      setNotice(null);
      setError(null);
      setServerErrors([]);
      setJsonStatus(unchanged ? "Workflow saved." : "Workflow changed while saving. Saving again…");
      console.info("[workflow-editor] save ok", {
        workflowId: updated.id,
        revision: updated.revision,
        blocks: Array.isArray(updated.program?.blocks) ? updated.program.blocks.length : 0,
        unchanged,
      });
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      const details = (caught as Error & { details?: { errors?: WorkflowIssue[] } }).details;
      if (Array.isArray(details?.errors)) setServerErrors(details.errors);
      const message =
        status === 409 ? "This workflow changed on another client. Reload before saving." : caught instanceof Error ? caught.message : "Save failed.";
      setError(message);
      setJsonStatus(message);
      console.info("[workflow-editor] save failed", {
        workflowId: current.id,
        status: status ?? null,
        message,
        errors: details?.errors ?? null,
      });
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (saveAgainRef.current) {
        saveAgainRef.current = false;
        if (dirtyRef.current) void persist();
      }
    }
  }

  useEffect(() => {
    if (!definition || !dirty) {
      return;
    }
    if (!publishValidation.ok) {
      console.info("[workflow-editor] autosave waiting", {
        reason: "invalid",
        workflowId: definition.id,
        errors: publishValidation.errors,
      });
      return;
    }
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

  useEffect(() => {
    if (editingName) nameFieldRef.current?.focus();
  }, [editingName]);

  useEffect(() => {
    if (editingDescription) descriptionFieldRef.current?.focus();
  }, [editingDescription]);

  useEffect(() => {
    if (inputModal) inputNameRef.current?.focus();
  }, [inputModal]);

  function commitNameEdit() {
    setEditingName(false);
    const trimmed = name.trim();
    if (trimmed === "") {
      setName(definition?.name ?? "Untitled workflow");
      return;
    }
    if (trimmed !== name) setName(trimmed);
    if (trimmed !== (definition?.name ?? "")) markDirty();
  }

  function commitDescriptionEdit() {
    setEditingDescription(false);
    const trimmed = description.trim();
    if (trimmed === "") {
      setDescription("");
      if ((definition?.description ?? "") !== "") markDirty();
      return;
    }
    if (trimmed !== description) setDescription(trimmed);
    if (trimmed !== (definition?.description ?? "")) markDirty();
  }

  function openAddInputModal() {
    if (program.inputs.length >= WORKFLOW_MAX_INPUTS) return;
    setInputModalError(null);
    setInputDraft(emptyInputDraft(program.inputs.length));
    setInputModal({ mode: "add" });
  }

  function openEditInputModal(index: number) {
    const current = program.inputs[index];
    if (!current) return;
    setInputModalError(null);
    setInputDraft(inputDraftFromWorkflowInput(current));
    setInputModal({ mode: "edit", index });
  }

  function closeInputModal() {
    setInputModal(null);
    setInputModalError(null);
  }

  function submitInputModal() {
    const trimmedName = inputDraft.name.trim();
    if (trimmedName === "") {
      setInputModalError("Input name is required.");
      return;
    }
    const duplicate = program.inputs.some((item, index) => item.name === trimmedName && (inputModal?.mode !== "edit" || index !== inputModal.index));
    if (duplicate) {
      setInputModalError("An input with this name already exists.");
      return;
    }
    let nextInput: WorkflowInput;
    try {
      nextInput = workflowInputFromDraft(inputDraft, trimmedName);
    } catch (caught) {
      setInputModalError(caught instanceof Error ? caught.message : "Default value is invalid.");
      return;
    }
    markDirty();
    if (inputModal?.mode === "edit") {
      setProgram({
        ...program,
        inputs: program.inputs.map((item, index) => (index === inputModal.index ? nextInput : item)),
      });
    } else {
      setProgram({ ...program, inputs: [...program.inputs, nextInput] });
    }
    closeInputModal();
  }

  function runExport() {
    if (!definition?.saved) return;
    void exportWorkflow(definition.id)
      .then((exported) => {
        jsonDirtyRef.current = true;
        setJsonText(JSON.stringify(exported.program, null, 2));
        downloadJson(`${definition.name || "workflow"}.json`, exported.program);
        setNotice("Exported the workflow.");
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : "Export failed."));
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

  const displayName = name.trim() === "" ? "Untitled workflow" : name.trim();
  const showDescription = description.trim() !== "";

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
        <div className="workflow-editor-title">
          <div className="workflow-editor-name-row">
            {editingName ? (
              <input
                ref={nameFieldRef}
                className="workflow-inline-name-input"
                value={name}
                maxLength={WORKFLOW_MAX_NAME}
                aria-label="Workflow name"
                onChange={(event) => {
                  markDirty();
                  setName(event.target.value);
                }}
                onBlur={commitNameEdit}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitNameEdit();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setName(definition.name);
                    setEditingName(false);
                  }
                }}
              />
            ) : (
              <h1>
                <button type="button" className="workflow-inline-title" onClick={() => setEditingName(true)}>
                  {displayName}
                </button>
              </h1>
            )}
            <span className="workflow-save-indicator" role="status" aria-live="polite">
              {saving ? <Loader2 className="spinner" aria-hidden="true" /> : null}
              <span className="sr-only">{saving ? "Saving workflow" : ""}</span>
            </span>
          </div>
          {showDescription || editingDescription ? (
            editingDescription ? (
              <input
                ref={descriptionFieldRef}
                className="workflow-inline-description-input"
                value={description}
                maxLength={WORKFLOW_MAX_DESCRIPTION}
                aria-label="Workflow description"
                onChange={(event) => {
                  markDirty();
                  setDescription(event.target.value);
                }}
                onBlur={commitDescriptionEdit}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitDescriptionEdit();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setDescription(definition.description ?? "");
                    setEditingDescription(false);
                  }
                }}
              />
            ) : (
              <button type="button" className="workflow-inline-description" onClick={() => setEditingDescription(true)}>
                {description.trim()}
              </button>
            )
          ) : null}
          {program.inputs.length > 0 ? (
            <div className="workflow-input-chips" aria-label="Workflow inputs">
              {program.inputs.map((input, index) => (
                <button
                  key={`${input.name}-${index}`}
                  type="button"
                  className="workflow-input-chip"
                  onClick={() => openEditInputModal(index)}
                >
                  {input.name}
                  <span className="workflow-input-chip-meta">{input.type}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="row workflow-editor-actions">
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
          <button
            type="button"
            className="btn-secondary"
            disabled={!definition.saved || busy || saving}
            onClick={runExport}
          >
            Export
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || saving || program.inputs.length >= WORKFLOW_MAX_INPUTS}
            onClick={openAddInputModal}
          >
            Add input
          </button>
          <button
            type="button"
            className="btn-secondary"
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
          <button type="button" className="btn-secondary" disabled={busy || saving} onClick={() => void patchFlags({ archived: !definition.archived })}>
            {definition.archived ? "Unarchive" : "Archive"}
          </button>
          <button
            type="button"
            className="btn-secondary"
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
      </header>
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
      <details className="workflow-settings workflow-json">
        <summary>Advanced JSON</summary>
        <textarea
          className="workflow-json-editor"
          value={jsonText}
          spellCheck={false}
          onChange={(event) => {
            jsonDirtyRef.current = true;
            setJsonText(event.target.value);
            setJsonStatus("JSON edited. Click Apply JSON to update the workflow.");
          }}
        />
        <div className="row">
          <button
            type="button"
            onClick={() => {
              const parsed = parseWorkflowEditorJson(jsonText, name);
              console.info("[workflow-editor] apply-json", {
                ok: parsed.ok,
                chars: jsonText.length,
                error: parsed.ok ? null : parsed.error,
                blocks: parsed.ok ? parsed.program.blocks.length : 0,
              });
              if (!parsed.ok) {
                setError(parsed.error);
                setJsonStatus(parsed.error);
                return;
              }
              const next = parsed.program;
              const nextName = typeof next.name === "string" && next.name.trim() !== "" ? next.name : name;
              const nextDescription = typeof next.description === "string" ? next.description : description;
              const nextDraft = {
                ...programWithMeta(next, nextName, nextDescription),
                blocks: syncWorkflowBlockLabels(next.blocks),
              };
              const nextValidation = validateWorkflowProgram(nextDraft, { ...catalogueOptions, publish: true });
              jsonDirtyRef.current = false;
              draftRef.current = nextDraft;
              nameRef.current = nextName;
              descriptionRef.current = nextDescription;
              markDirty();
              setProgram(next);
              setName(nextName);
              setDescription(nextDescription);
              setJsonText(JSON.stringify(nextDraft, null, 2));
              setError(null);
              if (!nextValidation.ok) {
                setServerErrors(nextValidation.errors);
                setJsonStatus("JSON applied in the editor, but it was not saved because validation failed.");
                console.info("[workflow-editor] apply-json invalid", { errors: nextValidation.errors });
                return;
              }
              setServerErrors([]);
              setJsonStatus("JSON applied. Saving…");
              void persist(nextDraft);
            }}
          >
            Apply JSON
          </button>
        </div>
        {jsonStatus ? (
          <p className="workflow-json-status" role="status">
            {jsonStatus}
          </p>
        ) : null}
      </details>

      {inputModal ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={() => {
            closeInputModal();
          }}
        >
          <div
            className="modal workflow-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workflow-input-modal-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="workflow-modal-head">
              <div>
                <h2 id="workflow-input-modal-title">{inputModal.mode === "edit" ? "Edit input" : "Add input"}</h2>
              </div>
              <button type="button" className="icon-button" aria-label="Close input editor" onClick={closeInputModal}>
                <X aria-hidden="true" />
              </button>
            </header>
            {inputModalError ? (
              <div className="banner banner-error" role="alert">
                <p>{inputModalError}</p>
              </div>
            ) : null}
            <form
              className="stack"
              onSubmit={(event) => {
                event.preventDefault();
                submitInputModal();
              }}
            >
              <label>
                Name
                <input
                  ref={inputNameRef}
                  value={inputDraft.name}
                  onChange={(event) => setInputDraft({ ...inputDraft, name: event.target.value })}
                />
              </label>
              <label>
                Type
                <select
                  value={inputDraft.type}
                  onChange={(event) => setInputDraft({ ...inputDraft, type: event.target.value as WorkflowInput["type"] })}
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
                  checked={inputDraft.required}
                  onChange={(event) => setInputDraft({ ...inputDraft, required: event.target.checked })}
                />
                <span>Required</span>
              </label>
              <label>
                Default
                <input
                  value={inputDraft.defaultRaw}
                  placeholder={inputDraft.type === "array" || inputDraft.type === "object" ? "JSON value or leave empty" : ""}
                  onChange={(event) => setInputDraft({ ...inputDraft, defaultRaw: event.target.value })}
                />
              </label>
              <div className="row workflow-modal-actions">
                {inputModal.mode === "edit" ? (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      if (!inputModal || inputModal.mode !== "edit") return;
                      if (!window.confirm(`Remove input "${program.inputs[inputModal.index]?.name ?? ""}"?`)) return;
                      markDirty();
                      setProgram({ ...program, inputs: program.inputs.filter((_, index) => index !== inputModal.index) });
                      closeInputModal();
                    }}
                  >
                    Remove
                  </button>
                ) : (
                  <button type="button" onClick={closeInputModal}>
                    Cancel
                  </button>
                )}
                <button type="submit" className="btn-primary">
                  {inputModal.mode === "edit" ? "Save input" : "Add input"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </section>
  );
}

type InputDraft = {
  name: string;
  type: WorkflowInput["type"];
  required: boolean;
  defaultRaw: string;
};

function emptyInputDraft(sequence = 0): InputDraft {
  return { name: `input${sequence + 1}`, type: "string", required: false, defaultRaw: "" };
}

function inputDraftFromWorkflowInput(input: WorkflowInput): InputDraft {
  return {
    name: input.name,
    type: input.type,
    required: input.required,
    defaultRaw: input.default === undefined ? "" : typeof input.default === "string" ? input.default : JSON.stringify(input.default),
  };
}

function workflowInputFromDraft(draft: InputDraft, name: string): WorkflowInput {
  const base: WorkflowInput = { name, type: draft.type, required: draft.required };
  const raw = draft.defaultRaw.trim();
  if (raw === "") {
    return base;
  }
  if (draft.type === "bool") {
    if (raw !== "true" && raw !== "false") {
      throw new Error('Bool default must be "true" or "false".');
    }
    return { ...base, default: raw === "true" };
  }
  if (draft.type === "number") {
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new Error("Number default must be a finite number.");
    }
    return { ...base, default: value };
  }
  if (draft.type === "array" || draft.type === "object") {
    try {
      return { ...base, default: JSON.parse(raw) as unknown };
    } catch {
      throw new Error("Array and object defaults must be valid JSON.");
    }
  }
  return { ...base, default: raw };
}
