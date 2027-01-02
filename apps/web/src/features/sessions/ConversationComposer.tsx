import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { ArrowUp, Check, ChevronDown, Loader2, Mic, Paperclip, Sparkles, Square } from "lucide-react";
import {
  decodeComposerSelection,
  encodeComposerSelection,
  type CapabilityCatalogue,
  type SessionRecord,
  type WorkflowDefinition,
  type WorkflowInput,
} from "@agentator/contracts";
import { ComposerAttach, type ComposerAttachHandle } from "./ComposerAttach";
import { caretAfterPaste } from "./composerPaste";
import { catalogueModels, catalogueModes, composerModeLabel, draftKey, modelSupportsFast, nativeModeLabel } from "./conversationHelpers";

export function ConversationComposer({
  session,
  draft,
  draftRevision,
  textareaRef,
  modelId,
  fast,
  mode,
  modeChoice,
  workflows,
  catalogue,
  sending,
  workflowSelected,
  selectedWorkflow,
  workflowInputs,
  workflowParams,
  paramIssues,
  workflowDeferred,
  archived,
  createBlocked,
  onDraftChange,
  onBumpDraft,
  onModelChange,
  onFastChange,
  onModeChange,
  onWorkflowParam,
  onSend,
  onStartWorkflow,
  onAttachmentChange,
  attachmentId,
  onRecordingChange,
}: {
  session: SessionRecord | null;
  draft: string;
  draftRevision: number;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  modelId: string;
  fast: boolean;
  mode: string;
  modeChoice: string;
  workflows: WorkflowDefinition[];
  catalogue: CapabilityCatalogue | null;
  sending: boolean;
  workflowSelected: boolean;
  selectedWorkflow: { definitionId: string } | null;
  workflowInputs: WorkflowInput[];
  workflowParams: Record<string, string>;
  paramIssues: Array<{ name: string; message: string }>;
  workflowDeferred: boolean;
  archived: boolean;
  createBlocked: boolean;
  onDraftChange: (value: string) => void;
  onBumpDraft: () => void;
  onModelChange: (value: string) => void;
  onFastChange: (value: boolean) => void;
  onModeChange: (value: string) => void;
  onWorkflowParam: (name: string, value: string) => void;
  onSend: (modelId: string, mode: string) => void;
  onStartWorkflow: () => void;
  onAttachmentChange: (id: string | null) => void;
  attachmentId: string | null;
  onRecordingChange?: (recording: boolean) => void;
}) {
  const [modeOpen, setModeOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const modeRef = useRef<HTMLDivElement | null>(null);
  const modelRef = useRef<HTMLDivElement | null>(null);
  const attachRef = useRef<ComposerAttachHandle | null>(null);
  const pasteCaretRef = useRef<number | null>(null);
  const models = catalogueModels(catalogue);
  const modes = catalogueModes(catalogue);
  const speedExposed = catalogue?.speedExposed !== false;
  const fastAvailable = speedExposed && modelSupportsFast(catalogue, modelId);
  const selected = decodeComposerSelection(modeChoice);
  const sendDisabled =
    sending ||
    draft.trim() === "" ||
    archived ||
    createBlocked ||
    workflowSelected ||
    (session?.state === "awaiting_plan_review" && mode === "agent");

  useLayoutEffect(() => {
    const area = textareaRef.current;
    if (!area || recording) return;
    area.style.height = "0px";
    area.style.height = `${area.scrollHeight}px`;
    const caret = pasteCaretRef.current;
    if (caret === null) return;
    pasteCaretRef.current = null;
    area.focus();
    area.setSelectionRange(caret, caret);
  }, [draft, recording, textareaRef]);

  useEffect(() => {
    const onResize = () => {
      const area = textareaRef.current;
      if (!area || recording) return;
      area.style.height = "0px";
      area.style.height = `${area.scrollHeight}px`;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [recording, textareaRef]);

  useEffect(() => {
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (modeRef.current && !modeRef.current.contains(target)) setModeOpen(false);
      if (modelRef.current && !modelRef.current.contains(target)) setModelOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setModeOpen(false);
        setModelOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (workflowSelected) {
      onStartWorkflow();
      return;
    }
    onSend(modelId, mode);
  }

  function onComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (workflowSelected) onStartWorkflow();
      else onSend(modelId, mode);
    }
  }

  function onComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = event.clipboardData.getData("text/plain");
    if (pasted === "") return;
    event.preventDefault();
    const area = event.currentTarget;
    const next = caretAfterPaste(draft, area.selectionStart, area.selectionEnd, pasted);
    pasteCaretRef.current = next.caret;
    onDraftChange(next.text);
    window.requestAnimationFrame(() => {
      const field = textareaRef.current;
      const caret = pasteCaretRef.current;
      if (!field || caret === null) return;
      pasteCaretRef.current = null;
      field.focus();
      field.setSelectionRange(caret, caret);
    });
  }

  return (
    <form className="composer conversation-composer" onSubmit={submit}>
      {!archived ? (
        <ComposerAttach
          ref={attachRef}
          session={session}
          draft={draft}
          setDraft={(value) => {
            onDraftChange(value);
            if (session) localStorage.setItem(draftKey(session.id), value);
          }}
          draftRevision={draftRevision}
          bumpDraftRevision={onBumpDraft}
          textareaRef={textareaRef}
          disabled={archived}
          attachmentId={attachmentId}
          onAttachmentChange={onAttachmentChange}
          onRecordingChange={(next) => {
            setRecording(next);
            onRecordingChange?.(next);
          }}
          onTranscribingChange={setTranscribing}
        />
      ) : null}
      <label className="sr-only" htmlFor="conversation-prompt">
        Prompt
      </label>
      {recording ? null : (
        <textarea
          id="conversation-prompt"
          ref={textareaRef}
          rows={1}
          value={draft}
          placeholder="Message the agent…"
          disabled={archived || createBlocked}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={onComposerKey}
          onPaste={onComposerPaste}
        />
      )}
      <div className="composer-toolbar">
        <div className="composer-tools">
          <button
            type="button"
            className="icon-button"
            aria-label="Attach"
            disabled={archived || createBlocked}
            onClick={() => {
              attachRef.current?.attach();
            }}
          >
            <Paperclip aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={transcribing ? "Transcribing" : recording ? "Stop recording" : "Dictate"}
            disabled={archived || createBlocked || transcribing}
            onClick={() => {
              if (recording) attachRef.current?.stop();
              else attachRef.current?.dictate();
            }}
          >
            {transcribing ? <Loader2 className="spinner" aria-hidden="true" /> : recording ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}
          </button>
          <div className="picker" ref={modeRef}>
            <button
              type="button"
              className="picker-trigger"
              aria-haspopup="listbox"
              aria-expanded={modeOpen}
              aria-label="Conversation mode"
              onClick={() => {
                setModeOpen((open) => !open);
                setModelOpen(false);
              }}
            >
              <Sparkles aria-hidden="true" />
              {composerModeLabel(modeChoice, workflows)}
              <ChevronDown aria-hidden="true" />
            </button>
            {modeOpen ? (
              <div className="picker-menu" role="listbox" aria-label="Conversation mode">
                <p className="picker-label">Conversation mode</p>
                {modes.map((item) => (
                  <button
                    key={`native:${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={modeChoice === `native:${item.id}`}
                    className={modeChoice === `native:${item.id}` ? "picker-option selected" : "picker-option"}
                    onClick={() => {
                      onModeChange(`native:${item.id}`);
                      setModeOpen(false);
                    }}
                  >
                    <strong>{nativeModeLabel(item.id)}</strong>
                    <span>{item.id === "plan" ? "Native planning mode" : "Direct coding conversation"}</span>
                    {modeChoice === `native:${item.id}` ? <Check aria-hidden="true" /> : null}
                  </button>
                ))}
                {catalogue && !catalogue.modes.some((item) => item.id === mode) && !workflowSelected ? (
                  <button type="button" role="option" className="picker-option selected" onClick={() => setModeOpen(false)}>
                    <strong>{mode}</strong>
                    <span>native</span>
                  </button>
                ) : null}
                {workflows.map((item) => {
                  const value = encodeComposerSelection({ kind: "workflow", definitionId: item.id });
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={modeChoice === value}
                      className={modeChoice === value ? "picker-option selected" : "picker-option"}
                      onClick={() => {
                        onModeChange(value);
                        setModeOpen(false);
                      }}
                    >
                      <strong>{item.name}</strong>
                      <span>User-created workflow</span>
                      {modeChoice === value ? <Check aria-hidden="true" /> : null}
                    </button>
                  );
                })}
                {selected?.kind === "workflow" && !workflows.some((item) => item.id === selected.definitionId && item.saved) ? (
                  <button type="button" role="option" className="picker-option selected" onClick={() => setModeOpen(false)}>
                    <strong>Selected workflow</strong>
                    <span>workflow</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="picker" ref={modelRef}>
            <button
              type="button"
              className="picker-trigger"
              aria-haspopup="listbox"
              aria-expanded={modelOpen}
              aria-label="Select model"
              onClick={() => {
                setModelOpen((open) => !open);
                setModeOpen(false);
              }}
            >
              {modelId}
              <ChevronDown aria-hidden="true" />
            </button>
            {modelOpen ? (
              <div className="picker-menu" role="listbox" aria-label="Select model">
                <p className="picker-label">Select model</p>
                {models.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={modelId === item.id}
                    className={modelId === item.id ? "picker-option selected" : "picker-option"}
                    onClick={() => {
                      onModelChange(item.id);
                      if (!modelSupportsFast(catalogue, item.id)) onFastChange(false);
                      setModelOpen(false);
                    }}
                  >
                    <strong>{item.id}</strong>
                    {modelId === item.id ? <Check aria-hidden="true" /> : null}
                  </button>
                ))}
                {catalogue && !catalogue.models.some((item) => item.id === modelId) ? (
                  <button type="button" role="option" className="picker-option selected" onClick={() => setModelOpen(false)}>
                    <strong>{modelId}</strong>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {speedExposed ? (
            <label className="speed-toggle">
              Fast
              <button
                type="button"
                role="switch"
                aria-checked={fast && fastAvailable}
                aria-label="Fast"
                disabled={archived || createBlocked || !fastAvailable}
                className={fast && fastAvailable ? "speed-switch on" : "speed-switch"}
                onClick={() => onFastChange(!(fast && fastAvailable))}
              >
                <span aria-hidden="true" />
              </button>
            </label>
          ) : null}
          <select className="sr-only" name="model" value={modelId} onChange={(event) => onModelChange(event.target.value)} aria-hidden="true" tabIndex={-1}>
            {models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}
              </option>
            ))}
            {catalogue && !catalogue.models.some((item) => item.id === modelId) ? <option value={modelId}>{modelId}</option> : null}
          </select>
          <select className="sr-only" name="mode" value={modeChoice} onChange={(event) => onModeChange(event.target.value)} aria-hidden="true" tabIndex={-1}>
            <optgroup label="Native modes">
              {modes.map((item) => (
                <option key={`native:${item.id}`} value={`native:${item.id}`}>
                  {item.id} · native
                </option>
              ))}
              {catalogue && !catalogue.modes.some((item) => item.id === mode) && !workflowSelected ? (
                <option value={`native:${mode}`}>{mode} · native</option>
              ) : null}
            </optgroup>
            <optgroup label="Custom workflows">
              {workflows.map((item) => (
                <option key={item.id} value={encodeComposerSelection({ kind: "workflow", definitionId: item.id })}>
                  {item.name} · workflow
                </option>
              ))}
              {selected?.kind === "workflow" && !workflows.some((item) => item.id === selected.definitionId && item.saved) ? (
                <option value={modeChoice}>Selected workflow · workflow</option>
              ) : null}
            </optgroup>
          </select>
        </div>
        <button type="submit" className="btn-primary" disabled={workflowSelected ? sending || draft.trim() === "" || archived || createBlocked || paramIssues.length > 0 || workflowDeferred : sendDisabled}>
          {sending ? "Sending…" : workflowSelected ? "Start workflow" : "Send"}
          <ArrowUp aria-hidden="true" />
        </button>
      </div>
      {workflowSelected && selectedWorkflow ? (
        <section className="stack workflow-composer-inputs">
          <p>
            Custom workflow {selectedWorkflow.definitionId}. Native mode ids and workflow ids stay distinct even if labels
            collide.
          </p>
          <p>Input context uses the composer prompt as userPrompt. Declared inputs are validated before start.</p>
          {workflowInputs.length === 0 ? <p>This workflow declares no extra inputs.</p> : null}
          {workflowInputs.map((input) => (
            <label key={input.name}>
              {input.name} ({input.type}
              {input.required ? ", required" : ""})
              {input.type === "bool" ? (
                <select value={workflowParams[input.name] ?? "false"} onChange={(event) => onWorkflowParam(input.name, event.target.value)}>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input value={workflowParams[input.name] ?? ""} onChange={(event) => onWorkflowParam(input.name, event.target.value)} />
              )}
            </label>
          ))}
          {paramIssues.length > 0 ? (
            <ul>
              {paramIssues.map((issue) => (
                <li key={issue.name}>{issue.message}</li>
              ))}
            </ul>
          ) : (
            <p>Declared inputs match the required types.</p>
          )}
          <p>Allowed actions stay within this session and the frozen project scope. Workflow execution cannot change credential or project scope.</p>
          {workflowDeferred ? (
            <p>This published workflow contains blocks that cannot start yet.</p>
          ) : (
            <p>Start creates one durable run with the current saved workflow. Each generated prompt is dispatched as one native turn in this session.</p>
          )}
        </section>
      ) : null}
      {catalogue && (!catalogue.models.some((item) => item.id === modelId) || (!workflowSelected && !catalogue.modes.some((item) => item.id === mode))) ? (
        <p role="alert">The selected model or mode is not available (unsupported_capability).</p>
      ) : null}
    </form>
  );
}
