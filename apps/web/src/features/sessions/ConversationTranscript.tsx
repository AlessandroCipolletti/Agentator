import { FileText, Mic, Sparkles, User } from "lucide-react";
import type { TranscriptMessage } from "@agentator/contracts";
import { formatClock } from "./conversationHelpers";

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
  onCopy,
  onOpenPlan,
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
  onCopy: (id: string, content: string) => void;
  onOpenPlan: (next: { path: string; size?: number; hash?: string; rootId?: string }) => void;
}) {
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
      </div>
    );
  }

  return (
    <div className="transcript-list">
      <p className="muted-copy">This is a reduced transcript. Diffs, terminal output, tool logs, and deltas are not stored.</p>
      {messages.map((message) => {
        const owner = message.role === "owner";
        return (
          <article key={message.id} className={owner ? "transcript-message owner" : "transcript-message assistant"}>
            <header>
              <span className="transcript-avatar" aria-hidden="true">
                {owner ? <User /> : <Sparkles />}
              </span>
              <strong>{owner ? "You" : "Grok"}</strong>
              <time dateTime={message.createdAt}>{formatClock(message.createdAt)}</time>
            </header>
            <p className="transcript-body">{message.content}</p>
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
            <button type="button" className="text-button" onClick={() => onCopy(message.id, message.content)}>
              {owner ? "Copy prompt" : "Copy result"}
            </button>
          </article>
        );
      })}
      {copied ? <p>Copied.</p> : null}
      {copyFallback ? (
        <label>
          Selected text
          <textarea readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} />
        </label>
      ) : null}
    </div>
  );
}
