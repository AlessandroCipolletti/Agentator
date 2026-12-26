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
  questionAnswerBody,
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
  if (item.state === "stale") return "Stale";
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
          key={`${item.id}:${item.revision}`}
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
  const [confirmSensitive, setConfirmSensitive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);
  const pending = item.state === "pending";
  const sensitive = item.kind === "permission" && isSensitivePermission(item.schema);

  useEffect(() => {
    setDrafts(defaultDrafts(item));
    setConfirmSensitive(false);
    setError(null);
  }, [item.id, item.revision, item.state]);

  useEffect(() => {
    if (!focused) return;
    const node = document.getElementById(`interaction-${item.id}`);
    node?.scrollIntoView({ block: "nearest" });
    node?.focus();
  }, [focused, item.id]);

  const kindClass =
    item.kind === "permission" ? "card-permission" : item.kind === "plan_review" ? "card-plan" : "card-question";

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
            <button type="submit" disabled={submitting}>
              {submitting ? "Submitting…" : "Submit answer"}
            </button>
          ) : null}
        </form>
      ) : null}
      {item.kind === "permission" ? <PermissionFields item={item} /> : null}
      {item.kind === "plan_review" ? (
        <PlanReviewFields item={item} />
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
      {pending && item.kind === "plan_review" ? (
        <p>Plan review stays pending until the Step 13 review card. Opening this page does not approve the plan.</p>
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
  return (
    <div className="stack">
      <p>{displayText(item.schema.title) || "Plan review"}</p>
      {item.schema.planName ? <p>Plan: {displayText(item.schema.planName)}</p> : null}
      <p>This pending plan review is labeled separately from questions and permissions.</p>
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
      return answer.outcome ?? "answered";
    }
    return (answer.answers ?? [])
      .map((entry) => `${entry.questionId}: ${(entry.selectedOptionIds ?? []).join(", ") || entry.customText || ""}`)
      .join("; ");
  }, [answer, item.kind]);
  return <p>Recorded answer: {text}</p>;
}
