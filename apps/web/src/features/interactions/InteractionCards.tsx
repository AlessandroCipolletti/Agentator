import { useEffect, useMemo, useState } from "react";
import type { InteractionRecord } from "@agentator/contracts";
import { answerInteraction } from "../../api/client";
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

export function InteractionCards({ interactions, workerOnline, focusId, onChanged }: Props) {
  const visible = interactions.filter((item) =>
    ["pending", "answered", "delivering", "acknowledged", "stale", "cancelled"].includes(item.state),
  );
  if (visible.length === 0) {
    return null;
  }
  return (
    <div className="stack interaction-stack">
      <h2>Native requests</h2>
      <p>These cards answer the native request. Composer text is a follow-up, not an answer.</p>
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
      className={`interaction-card ${kindClass}`}
      tabIndex={-1}
      aria-labelledby={`interaction-title-${item.id}`}
    >
      <h3 id={`interaction-title-${item.id}`}>
        {item.kind === "permission" ? "Permission request" : item.kind === "plan_review" ? "Plan review" : "Clarification"}
      </h3>
      <p>
        State: {item.state} · {statusLabel(item, workerOnline)}
      </p>
      <p>Interaction: {item.id}</p>
      <p>Session: {item.sessionId}</p>
      <p>Native session: {item.nativeSessionId}</p>
      <p>Native request: {item.nativeRequestId}</p>
      <p>Revision: {item.revision}</p>
      <p>Issued: {item.issuedAt}</p>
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
          <p>Question batch: {(item.schema.questions ?? []).length}</p>
          <QuestionFields item={item} drafts={drafts} disabled={!pending || submitting} onChange={setDrafts} />
          {pending ? (
            <button type="submit" disabled={submitting || questionInvalid !== null}>
              {submitting ? "Submitting…" : "Submit answer"}
            </button>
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
  return (
    <div className="stack">
      {(item.schema.questions ?? []).map((question, index) => {
        const draft = drafts[question.id] ?? { selectedOptionIds: [], customText: "" };
        return (
          <fieldset key={question.id} className="question-group" disabled={disabled}>
            <legend>
              Question {index + 1}: {displayText(question.question)}
            </legend>
            <p>Question id: {question.id}</p>
            {question.explanation ? <p>{displayText(question.explanation)}</p> : null}
            <p>
              {question.required ? "Required" : "Optional"} · {question.multiSelect ? "Select one or more" : "Select one"}
              {question.allowCustom ? " · Custom text allowed" : " · Custom text not offered"}
              {defaultOptionLabel(question) ? ` · Default: ${displayText(defaultOptionLabel(question))}` : ""}
            </p>
            {question.options.map((option) => {
              const checked = draft.selectedOptionIds.includes(option.id);
              return (
                <label key={option.id} className="choice">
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
                      onChange({
                        ...drafts,
                        [question.id]: { selectedOptionIds: selected, customText: question.multiSelect ? draft.customText : "" },
                      });
                    }}
                  />
                  <span>
                    {displayText(option.label)} ({option.id})
                    {option.description ? ` — ${displayText(option.description)}` : ""}
                  </span>
                </label>
              );
            })}
            {question.allowCustom ? (
              <label>
                Custom answer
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
  return (
    <div className="stack">
      <p>Action: {displayText(item.schema.action) || "permission"}</p>
      {item.schema.tool ? <p>Tool: {displayText(item.schema.tool)}</p> : null}
      {item.schema.command ? <p>Command: {displayText(item.schema.command)}</p> : null}
      {item.schema.path ? <p>Path: {displayText(item.schema.path)}</p> : null}
      {item.schema.reason ? <p>Reason: {displayText(item.schema.reason)}</p> : null}
      <p>
        Advertised options:{" "}
        {options.map((option) => `${option.name || option.optionId} (${option.optionId})`).join(", ") || "allow or deny"}
      </p>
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
  return (
    <div className="stack">
      {sensitive ? (
        <label className="choice">
          <input type="checkbox" checked={confirmSensitive} onChange={(event) => onConfirm(event.target.checked)} />
          Confirm this sensitive allow
        </label>
      ) : null}
      <div className="row">
        <button
          type="button"
          disabled={submitting || (sensitive && !confirmSensitive)}
          onClick={() =>
            void onSubmit({
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              decision: "allow",
              optionId: allow?.optionId,
              confirmSensitive: sensitive ? true : undefined,
            })
          }
        >
          Allow
        </button>
        <button
          type="button"
          disabled={submitting}
          onClick={() =>
            void onSubmit({
              expectedRevision: item.revision,
              nativeRequestId: item.nativeRequestId,
              decision: "deny",
              optionId: deny?.optionId,
            })
          }
        >
          Deny
        </button>
        {extra.map((option) => {
          const allowKind = isAllowOption(option);
          return (
            <button
              key={option.optionId}
              type="button"
              disabled={submitting || (allowKind && sensitive && !confirmSensitive)}
              onClick={() =>
                void onSubmit({
                  expectedRevision: item.revision,
                  nativeRequestId: item.nativeRequestId,
                  decision: allowKind ? "allow" : "deny",
                  optionId: option.optionId,
                  confirmSensitive: allowKind && sensitive ? true : undefined,
                })
              }
            >
              {displayText(option.name || option.optionId)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PlanReviewFields({ item }: { item: InteractionRecord }) {
  const preview = planPreviewText(item.schema);
  const artifact = item.schema.artifact;
  return (
    <div className="stack">
      <p>{displayText(item.schema.title) || "Plan review"}</p>
      {item.schema.planName ? <p>Plan: {displayText(item.schema.planName)}</p> : null}
      <p>This plan review is distinct from permission allow/deny and clarification questions. Opening this page does not approve the plan.</p>
      <p>Supported decisions: approve, request changes with notes, or cancel.</p>
      {artifact?.relativePath ? (
        <p>
          Artifact: {artifact.relativePath}
          {artifact.contentHash ? ` · hash ${artifact.contentHash}` : ""}
          {artifact.size ? ` · ${artifact.size} bytes` : ""}
        </p>
      ) : (
        <p>Workspace artifact path is not attached yet. The native plan content below is the review source.</p>
      )}
      {preview ? (
        <pre className="plan-preview">{preview}</pre>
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
  function submitOutcome(outcome: "approved" | "request_changes" | "abandoned") {
    const invalid = validatePlanDraft(outcome, outcome === "request_changes" ? notes : "");
    if (invalid) {
      onInvalid(`The answer was rejected (${invalid}).`);
      return;
    }
    void onSubmit(planAnswerBody(item, outcome, notes));
  }
  return (
    <div className="stack">
      <label>
        Request-changes notes
        <textarea value={notes} onChange={(event) => onNotes(event.target.value)} disabled={submitting} />
      </label>
      <div className="row plan-actions">
        <button type="button" disabled={submitting} onClick={() => submitOutcome("approved")}>
          {submitting ? "Submitting…" : "Approve plan"}
        </button>
        <button type="button" disabled={submitting} onClick={() => submitOutcome("request_changes")}>
          {submitting ? "Submitting…" : "Request changes"}
        </button>
        <button type="button" disabled={submitting} onClick={() => submitOutcome("abandoned")}>
          {submitting ? "Submitting…" : "Cancel plan"}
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
