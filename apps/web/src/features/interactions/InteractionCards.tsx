import { useEffect, useMemo, useState } from "react";
import { Check, CircleHelp, FileText, ShieldAlert } from "lucide-react";
import type { InteractionRecord } from "@agentator/contracts";
import { answerInteraction } from "../../api/client";
import { formatDateTime } from "../../formatDate";
import {
  defaultDrafts,
  defaultOptionLabel,
  displayText,
  isAllowOption,
  isDenyOption,
  isSensitivePermission,
  planAnswerBody,
  planPreviewText,
  questionAnswerBody,
  validatePlanDraft,
  validateQuestionDrafts,
  visiblePermissionOptions,
  type QuestionDraft,
} from "./validate";

type Props = {
  interactions: InteractionRecord[];
  workerOnline: boolean;
  focusId?: string | null;
  onChanged: () => Promise<void>;
};

function statusLabel(item: InteractionRecord, workerOnline: boolean): string {
  if (item.state === "acknowledged") return "Acknowledged";
  if (item.state === "answered" || item.state === "delivering") {
    return workerOnline ? "Accepted" : "Accepted, not yet delivered";
  }
  if (item.state === "stale") return item.staleReason ? `Stale: ${item.staleReason}` : "Stale";
  if (item.state === "cancelled") return "Cancelled";
  return "Pending";
}

function requestError(caught: unknown): string {
  const reason = (caught as Error & { reason?: string }).reason;
  const status = (caught as Error & { status?: number }).status;
  if (status === 409) return "This answer conflicted with the authoritative state. The card was refreshed.";
  if (reason) return `The answer was rejected (${reason}).`;
  return caught instanceof Error ? caught.message : "The answer was rejected.";
}

function cardTitle(item: InteractionRecord): string {
  if (item.kind === "permission") return "Permission required";
  if (item.kind === "plan_review") return displayText(item.schema.title) || "Review implementation plan";
  const questions = item.schema.questions ?? [];
  if (questions.length === 1) return displayText(questions[0]?.question) || "Clarification";
  return "Clarification";
}

export function InteractionCards({ interactions, workerOnline, focusId, onChanged, showHint = true }: Props & { showHint?: boolean }) {
  const visible = interactions.filter((item) =>
    ["pending", "answered", "delivering", "acknowledged", "stale", "cancelled"].includes(item.state),
  );
  if (visible.length === 0) {
    return null;
  }
  return (
    <div className="stack interaction-stack">
      {showHint ? <p className="muted-copy">These cards answer the native request. Composer text is a follow-up, not an answer.</p> : null}
      {visible.map((item) => (
        <InteractionCard
          key={item.id}
          item={item}
          workerOnline={workerOnline}
          focused={focusId === item.id}
          onChanged={onChanged}
        />
      ))}
    </div>
  );
}

function InteractionCard({
  item,
  workerOnline,
  focused,
  onChanged,
}: {
  item: InteractionRecord;
  workerOnline: boolean;
  focused: boolean;
  onChanged: () => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>(() => defaultDrafts(item));
  const [planNotes, setPlanNotes] = useState("");
  const [confirmSensitive, setConfirmSensitive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const pending = item.state === "pending";
  const sensitive = item.kind === "permission" && isSensitivePermission(item.schema);

  useEffect(() => {
    setDrafts(defaultDrafts(item));
    setPlanNotes("");
    setConfirmSensitive(false);
  }, [item.id, item.revision, item.state]);

  useEffect(() => {
    setError(null);
  }, [item.id, item.revision]);

  useEffect(() => {
    if (!focused) return;
    const node = document.getElementById(`interaction-${item.id}`);
    node?.scrollIntoView({ block: "nearest" });
    node?.focus();
  }, [focused, item.id]);

  const kindClass =
    item.kind === "permission" ? "card-permission" : item.kind === "plan_review" ? "card-plan" : "card-question";
  const questionInvalid = item.kind === "question" ? validateQuestionDrafts(item.schema.questions ?? [], drafts) : null;
  const TitleIcon = item.kind === "permission" ? ShieldAlert : item.kind === "plan_review" ? FileText : CircleHelp;

  async function submit(body: Record<string, unknown>) {
    if (!pending || submitting) return;
    const key = idempotencyKey ?? crypto.randomUUID();
    setIdempotencyKey(key);
    setSubmitting(true);
    try {
      await answerInteraction(item.id, body, key);
      setIdempotencyKey(null);
      setError(null);
      await onChanged();
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      setError(requestError(caught));
      if (status === 409 || status === 400) {
        await onChanged();
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <article
      id={`interaction-${item.id}`}
      className={`interaction-card ${kindClass}${pending ? " awaiting" : ""}`}
      tabIndex={-1}
      aria-labelledby={`interaction-title-${item.id}`}
    >
      <header className="interaction-card-head">
        <h3 id={`interaction-title-${item.id}`}>
          <TitleIcon aria-hidden="true" />
          {cardTitle(item)}
        </h3>
        {pending ? <span className="pill warn">Awaiting you</span> : <span className="pill">{statusLabel(item, workerOnline)}</span>}
      </header>
      <details className="interaction-meta">
        <summary>Request details</summary>
        <p>
          State: {item.state} · {statusLabel(item, workerOnline)}
        </p>
        <p>Interaction: {item.id}</p>
        <p>Session: {item.sessionId}</p>
        <p>Native session: {item.nativeSessionId}</p>
        <p>Native request: {item.nativeRequestId}</p>
        <p>Revision: {item.revision}</p>
        <p>Issued: {formatDateTime(item.issuedAt)}</p>
      </details>
      {item.state === "answered" || item.state === "delivering" ? <p>Accepted. The native runtime has not acknowledged this answer yet.</p> : null}
      {item.state === "acknowledged" ? <p>Acknowledged. The same native turn can continue.</p> : null}
      {item.state === "stale" || item.state === "cancelled" ? (
        <p>This request is no longer actionable. A previous answer is not applied to a later request.</p>
      ) : null}
      {item.kind === "question" ? (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending || submitting) return;
            const invalid = validateQuestionDrafts(item.schema.questions ?? [], drafts);
            if (invalid) {
              setError(`The answer was rejected (${invalid}).`);
              return;
            }
            void submit(questionAnswerBody(item, drafts));
          }}
        >
          <p className="muted-copy">Question batch: {(item.schema.questions ?? []).length}</p>
          <QuestionFields item={item} drafts={drafts} disabled={!pending || submitting} onChange={setDrafts} />
          {pending ? (
            <div className="interaction-actions">
              <button type="submit" className="btn-primary" disabled={submitting || questionInvalid !== null}>
                {submitting ? "Submitting…" : "Submit answer"}
              </button>
            </div>
          ) : null}
        </form>
      ) : null}
      {item.kind === "permission" ? <PermissionFields item={item} /> : null}
      {item.kind === "plan_review" ? (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <PlanReviewFields item={item} />
          {pending ? (
            <PlanReviewActions
              item={item}
              notes={planNotes}
              submitting={submitting}
              onNotes={setPlanNotes}
              onSubmit={submit}
              onInvalid={setError}
            />
          ) : null}
        </form>
      ) : null}
      {error ? (
        <p role="alert">{error}</p>
      ) : null}
      {pending && item.kind === "permission" ? (
        <PermissionActions
          item={item}
          sensitive={sensitive}
          confirmSensitive={confirmSensitive}
          submitting={submitting}
          onConfirm={setConfirmSensitive}
          onSubmit={submit}
        />
      ) : null}
      {item.answer ? <AnswerSummary item={item} /> : null}
    </article>
  );
}

function QuestionFields({
  item,
  drafts,
  disabled,
  onChange,
}: {
  item: InteractionRecord;
  drafts: Record<string, QuestionDraft>;
  disabled: boolean;
  onChange: (next: Record<string, QuestionDraft>) => void;
}) {
  const [otherOpen, setOtherOpen] = useState<Record<string, boolean>>({});
  return (
    <div className="stack">
      {(item.schema.questions ?? []).map((question) => {
        const draft = drafts[question.id] ?? { selectedOptionIds: [], customText: "" };
        const otherSelected = question.allowCustom && (!!otherOpen[question.id] || draft.customText.trim() !== "");
        return (
          <fieldset key={question.id} className="question-group" disabled={disabled}>
            <legend className={(item.schema.questions ?? []).length === 1 ? "sr-only" : undefined}>
              {displayText(question.question)}
            </legend>
            {question.explanation ? <p>{displayText(question.explanation)}</p> : null}
            <p className="muted-copy">
              {question.multiSelect ? "Select all that apply." : "Choose an option or provide a custom answer."}
            </p>
            <details className="interaction-meta">
              <summary>Question details</summary>
              <p>Question id: {question.id}</p>
              <p>
                {question.required ? "Required" : "Optional"} · {question.multiSelect ? "Select one or more" : "Select one"}
                {question.allowCustom ? " · Custom text allowed" : " · Custom text not offered"}
                {defaultOptionLabel(question) ? ` · Default: ${displayText(defaultOptionLabel(question))}` : ""}
              </p>
            </details>
            <div className="choice-list">
              {question.options.map((option) => {
                const checked = draft.selectedOptionIds.includes(option.id);
                return (
                  <label key={option.id} className={checked ? "choice choice-row selected" : "choice choice-row"}>
                    <input
                      type={question.multiSelect ? "checkbox" : "radio"}
                      name={`question-${item.id}-${question.id}`}
                      checked={checked}
                      onChange={() => {
                        const selected = question.multiSelect
                          ? checked
                            ? draft.selectedOptionIds.filter((id) => id !== option.id)
                            : [...draft.selectedOptionIds, option.id]
                          : [option.id];
                        if (!question.multiSelect) setOtherOpen((current) => ({ ...current, [question.id]: false }));
                        onChange({
                          ...drafts,
                          [question.id]: { selectedOptionIds: selected, customText: question.multiSelect ? draft.customText : "" },
                        });
                      }}
                    />
                    <span>
                      {displayText(option.label)}
                      {option.description ? ` — ${displayText(option.description)}` : ""}
                    </span>
                    {checked ? <Check aria-hidden="true" /> : null}
                  </label>
                );
              })}
              {question.allowCustom ? (
                <label className={otherSelected ? "choice choice-row selected" : "choice choice-row"}>
                  <input
                    type={question.multiSelect ? "checkbox" : "radio"}
                    name={`question-${item.id}-${question.id}`}
                    checked={otherSelected}
                    onChange={() => {
                      const nextOpen = !otherSelected;
                      setOtherOpen((current) => ({ ...current, [question.id]: nextOpen }));
                      onChange({
                        ...drafts,
                        [question.id]: {
                          selectedOptionIds: question.multiSelect ? draft.selectedOptionIds : [],
                          customText: nextOpen ? draft.customText : "",
                        },
                      });
                    }}
                  />
                  <span>{question.multiSelect ? "Other" : "Other — provide a custom answer"}</span>
                </label>
              ) : null}
            </div>
            {question.allowCustom && (question.multiSelect || otherSelected) ? (
              <label>
                {question.multiSelect ? "Additional context (optional)" : "Custom answer"}
                <textarea
                  value={draft.customText}
                  onChange={(event) =>
                    onChange({
                      ...drafts,
                      [question.id]: {
                        selectedOptionIds: question.multiSelect ? draft.selectedOptionIds : [],
                        customText: event.target.value,
                      },
                    })
                  }
                />
              </label>
            ) : null}
          </fieldset>
        );
      })}
    </div>
  );
}

function PermissionFields({ item }: { item: InteractionRecord }) {
  const options = visiblePermissionOptions(item.schema.options);
  const context = [item.schema.command, item.schema.path, item.schema.action, item.schema.tool]
    .map((value) => displayText(value))
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="stack">
      {context ? <p className="permission-context">{context}</p> : <p>Action: {displayText(item.schema.action) || "permission"}</p>}
      <details className="interaction-meta">
        <summary>Sanitized request fields</summary>
        <p>Action: {displayText(item.schema.action) || "permission"}</p>
        {item.schema.tool ? <p>Tool: {displayText(item.schema.tool)}</p> : null}
        {item.schema.command ? <p>Command: {displayText(item.schema.command)}</p> : null}
        {item.schema.path ? <p>Path: {displayText(item.schema.path)}</p> : null}
        {item.schema.reason ? <p>Reason: {displayText(item.schema.reason)}</p> : null}
        <p>
          Advertised options:{" "}
          {options.map((option) => `${option.name || option.optionId} (${option.optionId})`).join(", ") || "allow or deny"}
        </p>
      </details>
      <p>Local policy never grants always-approve and never widens filesystem scope. Denial is a first-class action.</p>
      {isSensitivePermission(item.schema) ? (
        <p>This request looks sensitive. Allow stays denied unless you confirm it. The default action is deny.</p>
      ) : null}
    </div>
  );
}

function PermissionActions({
  item,
  sensitive,
  confirmSensitive,
  submitting,
  onConfirm,
  onSubmit,
}: {
  item: InteractionRecord;
  sensitive: boolean;
  confirmSensitive: boolean;
  submitting: boolean;
  onConfirm: (value: boolean) => void;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
}) {
  const options = visiblePermissionOptions(item.schema.options);
  const allow = options.find(isAllowOption);
  const deny = options.find(isDenyOption);
  const extra = options.filter((option) => option !== allow && option !== deny);
  const [selected, setSelected] = useState<string>(sensitive ? (deny?.optionId ?? "deny") : (allow?.optionId ?? "allow"));

  function submitChoice(optionId: string, decision: "allow" | "deny") {
    void onSubmit({
      expectedRevision: item.revision,
      nativeRequestId: item.nativeRequestId,
      decision,
      optionId,
      confirmSensitive: decision === "allow" && sensitive ? true : undefined,
    });
  }

  const selectedOption = options.find((option) => option.optionId === selected);
  const selectedAllow = selected === "allow" || (selectedOption ? isAllowOption(selectedOption) : selected !== "deny");

  return (
    <div className="stack">
      <div className="choice-list" role="radiogroup" aria-label="Permission decision">
        <label className={selected === (allow?.optionId ?? "allow") ? "choice choice-row selected" : "choice choice-row"}>
          <input
            type="radio"
            name={`permission-${item.id}`}
            checked={selected === (allow?.optionId ?? "allow")}
            onChange={() => setSelected(allow?.optionId ?? "allow")}
          />
          <span>Allow once</span>
        </label>
        {extra.map((option) => (
          <label key={option.optionId} className={selected === option.optionId ? "choice choice-row selected" : "choice choice-row"}>
            <input
              type="radio"
              name={`permission-${item.id}`}
              checked={selected === option.optionId}
              onChange={() => setSelected(option.optionId)}
            />
            <span>{displayText(option.name || option.optionId)}</span>
          </label>
        ))}
        <label className={selected === (deny?.optionId ?? "deny") ? "choice choice-row selected" : "choice choice-row"}>
          <input
            type="radio"
            name={`permission-${item.id}`}
            checked={selected === (deny?.optionId ?? "deny")}
            onChange={() => setSelected(deny?.optionId ?? "deny")}
          />
          <span>Deny</span>
        </label>
      </div>
      {sensitive ? (
        <label className="choice">
          <input type="checkbox" checked={confirmSensitive} onChange={(event) => onConfirm(event.target.checked)} />
          Confirm this sensitive allow
        </label>
      ) : null}
      <div className="interaction-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={submitting || (selectedAllow && sensitive && !confirmSensitive)}
          onClick={() => submitChoice(selected, selectedAllow ? "allow" : "deny")}
        >
          Confirm decision
        </button>
      </div>
    </div>
  );
}

function PlanReviewFields({ item }: { item: InteractionRecord }) {
  const preview = planPreviewText(item.schema);
  const artifact = item.schema.artifact;
  const outline = preview
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^([-*]|\d+\.)\s+/.test(line))
    .slice(0, 8);
  return (
    <div className="stack">
      <p>{displayText(item.schema.title) || "Plan review"}</p>
      {item.schema.planName ? <p>Plan: {displayText(item.schema.planName)}</p> : null}
      <p>This plan review is distinct from permission allow/deny and clarification questions. Opening this page does not approve the plan.</p>
      <p>Supported decisions: approve, request changes with notes, or cancel.</p>
      {artifact?.relativePath ? (
        <div className="plan-file-row">
          <FileText aria-hidden="true" />
          <span>
            <strong>{artifact.relativePath}</strong>
            <span>
              Markdown
              {artifact.size ? ` · ${artifact.size} bytes` : ""}
              {artifact.contentHash ? ` · hash ${artifact.contentHash}` : ""}
            </span>
          </span>
          <button
            type="button"
            onClick={() => document.getElementById(`plan-preview-${item.id}`)?.scrollIntoView({ block: "nearest" })}
          >
            Open
          </button>
        </div>
      ) : (
        <p>Workspace artifact path is not attached yet. The native plan content below is the review source.</p>
      )}
      {artifact?.relativePath ? (
        <p className="muted-copy">
          Artifact: {artifact.relativePath}
          {artifact.contentHash ? ` · hash ${artifact.contentHash}` : ""}
          {artifact.size ? ` · ${artifact.size} bytes` : ""}
        </p>
      ) : null}
      {outline.length > 0 ? (
        <div>
          <p>Implementation outline</p>
          <ol>
            {outline.map((line) => (
              <li key={line}>{line.replace(/^([-*]|\d+\.)\s+/, "")}</li>
            ))}
          </ol>
        </div>
      ) : null}
      {preview ? (
        <pre className="plan-preview" id={`plan-preview-${item.id}`}>{preview}</pre>
      ) : (
        <p>The native plan preview is not available. A synthetic summary is not shown.</p>
      )}
      {item.schema.previewTruncated ? <p>The preview is bounded. The stored artifact remains the full native plan.</p> : null}
    </div>
  );
}

function PlanReviewActions({
  item,
  notes,
  submitting,
  onNotes,
  onSubmit,
  onInvalid,
}: {
  item: InteractionRecord;
  notes: string;
  submitting: boolean;
  onNotes: (value: string) => void;
  onSubmit: (body: Record<string, unknown>) => Promise<void>;
  onInvalid: (value: string) => void;
}) {
  const [notesOpen, setNotesOpen] = useState(false);
  function submitOutcome(outcome: "approved" | "request_changes" | "abandoned") {
    if (outcome === "request_changes" && notes.trim() === "") {
      setNotesOpen(true);
      onInvalid("The answer was rejected (feedback_required).");
      return;
    }
    const invalid = validatePlanDraft(outcome, outcome === "request_changes" ? notes : "");
    if (invalid) {
      onInvalid(`The answer was rejected (${invalid}).`);
      return;
    }
    void onSubmit(planAnswerBody(item, outcome, notes));
  }
  return (
    <div className="stack">
      {notesOpen || notes.trim() !== "" ? (
        <label>
          Request-changes notes
          <textarea value={notes} onChange={(event) => onNotes(event.target.value)} disabled={submitting} />
        </label>
      ) : null}
      <div className="row plan-actions">
        <button
          type="button"
          disabled={submitting}
          onClick={() => {
            if (notes.trim() === "") {
              setNotesOpen(true);
              return;
            }
            submitOutcome("request_changes");
          }}
        >
          {submitting ? "Submitting…" : "Request changes"}
        </button>
        <button type="button" disabled={submitting} onClick={() => submitOutcome("abandoned")}>
          {submitting ? "Submitting…" : "Cancel plan"}
        </button>
        <button type="button" className="btn-primary" disabled={submitting} onClick={() => submitOutcome("approved")}>
          {submitting ? "Submitting…" : "Approve plan"}
        </button>
      </div>
    </div>
  );
}

function AnswerSummary({ item }: { item: InteractionRecord }) {
  const answer = item.answer;
  const text = useMemo(() => {
    if (!answer) return "";
    if (item.kind === "permission") {
      return `${answer.decision ?? "answered"} · ${answer.optionId ?? ""}`.trim();
    }
    if (item.kind === "plan_review") {
      const outcome = answer.outcome ?? "answered";
      return answer.feedback ? `${outcome}: ${answer.feedback}` : outcome;
    }
    return (answer.answers ?? [])
      .map((entry) => `${entry.questionId}: ${(entry.selectedOptionIds ?? []).join(", ") || entry.customText || ""}`)
      .join("; ");
  }, [answer, item.kind]);
  return <p>Recorded answer: {text}</p>;
}
