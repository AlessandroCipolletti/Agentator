import type { Ref } from "react";
import { Archive, MoreHorizontal, RotateCcw } from "lucide-react";
import { sessionStatusLabel, statusClass } from "./conversationHelpers";
import type { SessionRecord } from "@agentator/contracts";

export function ConversationHeader({
  title,
  session,
  reachability,
  workerName,
  scopeChips,
  workspaceScope,
  detailsOpen,
  detailsButtonRef,
  canArchive,
  statusLabel,
  onToggleDetails,
  onArchive,
  onRestore,
}: {
  title: string;
  session: SessionRecord | null;
  reachability: string;
  workerName: string;
  scopeChips: string[];
  workspaceScope: boolean;
  detailsOpen: boolean;
  detailsButtonRef?: Ref<HTMLButtonElement>;
  canArchive: boolean;
  statusLabel?: string;
  onToggleDetails: () => void;
  onArchive: () => void;
  onRestore: () => void;
}) {
  const status = statusLabel ?? sessionStatusLabel(session, reachability, !session);
  return (
    <header className="conversation-header">
      <div className="conversation-heading">
        <h1>{title}</h1>
        <p className="conversation-meta">
          <span className={`pill ${statusClass(status)}`}>{status}</span>
          <span>Local Mac · {workerName}</span>
          {workspaceScope ? <span>Workspace scope</span> : null}
          {scopeChips.map((chip) => (
            <span key={chip} className="scope-chip">
              {chip}
            </span>
          ))}
        </p>
      </div>
      <div className="conversation-header-actions">
        {session?.archivedAt ? (
          <button type="button" className="icon-button" aria-label="Restore session" onClick={onRestore}>
            <RotateCcw aria-hidden="true" />
          </button>
        ) : canArchive ? (
          <button type="button" className="icon-button" aria-label="Archive session" onClick={onArchive}>
            <Archive aria-hidden="true" />
          </button>
        ) : null}
        <button
          ref={detailsButtonRef}
          type="button"
          className="icon-button"
          aria-label="Conversation details"
          aria-haspopup="dialog"
          aria-expanded={detailsOpen}
          onClick={onToggleDetails}
        >
          <MoreHorizontal aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
