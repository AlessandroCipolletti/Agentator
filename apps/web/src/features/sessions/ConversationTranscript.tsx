import { Check, Copy, FileText, Mic, Sparkles, User } from "lucide-react";
import type { InteractionRecord, TranscriptMessage } from "@agentator/contracts";
import { InteractionCards } from "../interactions";
import { formatClock } from "./conversationHelpers";

const VISIBLE_INTERACTION_STATES = ["pending", "answered", "delivering", "acknowledged", "stale", "cancelled"];

function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function ConversationTranscript({
  messages,
  emptyTitle,
  emptyBody,
  showEmptyScope,
  scopeChips,
  workspaceScope,
  copied,
  copyFallback,
  recording,
  interactions = [],
  workerOnline = false,
  awaitingReply = false,
  focusId = null,
  focusBlockId = null,
  onCopy,
  onOpenPlan,
  onInteractionChanged,
}: {
  messages: TranscriptMessage[];
  emptyTitle: string;
  emptyBody: string;
  showEmptyScope: boolean;
  scopeChips: string[];
  workspaceScope: boolean;
  copied: string | null;
  copyFallback: string | null;
  recording?: boolean;
  interactions?: InteractionRecord[];
  workerOnline?: boolean;
  awaitingReply?: boolean;
  focusId?: string | null;
  focusBlockId?: string | null;
  onCopy: (id: string, content: string) => void;
  onOpenPlan: (next: { path: string; size?: number; hash?: string; rootId?: string }) => void;
  onInteractionChanged?: () => Promise<void>;
}) {
  const visibleInteractions = interactions.filter((item) => VISIBLE_INTERACTION_STATES.includes(item.state));

  const thinking = awaitingReply ? (
    <p className="transcript-thinking" role="status">
      Thinking…
    </p>
  ) : null;

  if (messages.length === 0) {
    return (
      <div className="conversation-empty">
        <span className="conversation-empty-icon" aria-hidden="true">
          {recording ? <Mic /> : <Sparkles />}
        </span>
        <h2>{recording ? "Describe your idea" : emptyTitle}</h2>
        <p>{recording ? "Recording is transcribed into the message composer." : emptyBody}</p>
        {showEmptyScope && workspaceScope ? <p>Workspace scope uses the workspace root, not project roots.</p> : null}
        {showEmptyScope && scopeChips.length > 0 ? (
          <div className="scope-chip-row">
            {scopeChips.map((chip) => (
              <span key={chip} className="scope-chip">
                {chip}
              </span>
            ))}
          </div>
        ) : null}
        {showEmptyScope ? (
          <p className="muted-copy">This is a reduced transcript. Diffs, terminal output, tool logs, and deltas are not stored.</p>
        ) : null}
        {visibleInteractions.length > 0 && onInteractionChanged ? (
          <InteractionCards
            interactions={visibleInteractions}
            workerOnline={workerOnline}
            focusId={focusId}
            onChanged={onInteractionChanged}
          />
        ) : null}
        {thinking}
      </div>
    );
  }

  const timeline = [
    ...messages.map((message, index) => ({ kind: "message" as const, at: timeValue(message.createdAt), order: index, message })),
    ...visibleInteractions.map((interaction, index) => ({
      kind: "interaction" as const,
      at: timeValue(interaction.issuedAt),
      order: messages.length + index,
      interaction,
    })),
  ].sort((left, right) => left.at - right.at || left.order - right.order);

  let hintShown = false;

  return (
    <div className="transcript-list">
      <p className="muted-copy">This is a reduced transcript. Diffs, terminal output, tool logs, and deltas are not stored.</p>
      {timeline.map((entry) => {
        if (entry.kind === "interaction") {
          const showHint = !hintShown;
          hintShown = true;
          return onInteractionChanged ? (
            <InteractionCards
              key={entry.interaction.id}
              interactions={[entry.interaction]}
              workerOnline={workerOnline}
              focusId={focusId}
              showHint={showHint}
              onChanged={onInteractionChanged}
            />
          ) : null;
        }
        const message = entry.message;
        const owner = message.role === "owner";
        const focusedBlock = Boolean(focusBlockId && message.blockId === focusBlockId);
        return (
          <article
            key={message.id}
            id={message.blockId ? `block-${message.blockId}` : undefined}
            className={`${owner ? "transcript-message owner" : "transcript-message assistant"}${focusedBlock ? " focused-block" : ""}`}
          >
            <header>
              <span className="transcript-avatar" aria-hidden="true">
                {owner ? <User /> : <Sparkles />}
              </span>
              <strong>{owner ? "You" : "Grok"}</strong>
              <time dateTime={message.createdAt}>{formatClock(message.createdAt)}</time>
            </header>
            <div className="transcript-body-row">
              <p className="transcript-body">{message.content}</p>
              <button
                type="button"
                className={`transcript-copy${copied === message.id ? " copied" : ""}`}
                aria-label={copied === message.id ? "Copied" : owner ? "Copy prompt" : "Copy result"}
                onClick={() => onCopy(message.id, message.content)}
              >
                {copied === message.id ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              </button>
            </div>
            {message.attachmentRefs && message.attachmentRefs.length > 0 ? (
              <p className="muted-copy">
                Attachments: {message.attachmentRefs.map((ref) => `${ref.rootId ? `${ref.rootId}:` : ""}${ref.relativePath}`).join(", ")}
              </p>
            ) : null}
            {message.artifact?.relativePath ? (
              <p className="plan-chip">
                <FileText aria-hidden="true" />
                Plan artifact: {message.artifact.relativePath} · {message.artifact.size} bytes · {message.artifact.contentHash.slice(0, 12)}
                <button
                  type="button"
                  onClick={() =>
                    onOpenPlan({
                      path: message.artifact!.relativePath,
                      size: message.artifact!.size,
                      hash: message.artifact!.contentHash,
                      rootId: message.artifact!.rootId,
                    })
                  }
                >
                  Open plan preview
                </button>
              </p>
            ) : null}
            {message.errorSummary ? <p className="notice err">Error: {message.errorSummary}</p> : null}
            {message.origin === "workflow" || message.blockId ? (
              <p className="muted-copy">
                {message.origin === "workflow" ? "workflow prompt" : ""}
                {message.blockId ? ` · block ${message.blockId}` : ""}
              </p>
            ) : null}
          </article>
        );
      })}
      {thinking}
      {copyFallback ? (
        <label>
          Selected text
          <textarea readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} />
        </label>
      ) : null}
    </div>
  );
}
