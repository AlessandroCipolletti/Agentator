import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { NavLink, useNavigate, useParams } from "react-router-dom";
import { Plus } from "lucide-react";
import type { InboxItem, SessionRecord } from "@agentator/contracts";
import { fetchConversation, fetchInbox, fetchNotifications, fetchSessions, markNotificationRead, patchSession } from "../../api/client";
import { SessionPage } from "./SessionPage";

const WIDTH_KEY = "agentator.sessions.railWidth";
const DEFAULT_WIDTH = 200;
const MIN_WIDTH = 160;
const MAX_WIDTH = 480;
const LONG_PRESS_MS = 500;
const ATTENTION_KINDS = new Set(["question", "permission", "plan_review", "workflow_approval", "blocked", "failed"]);

type SessionMenu = {
  session: SessionRecord;
  x: number;
  y: number;
};

function clampWidth(value: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
}

function readStoredWidth(): number {
  try {
    const stored = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(stored) ? clampWidth(stored) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return date.toISOString();
}

function sessionHasNotice(sessionId: string, inbox: InboxItem[]): boolean {
  return inbox.some((item) => item.sessionId === sessionId && (item.unread || ATTENTION_KINDS.has(item.kind)));
}

function menuPosition(x: number, y: number): { x: number; y: number } {
  const width = 180;
  const height = 132;
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
  };
}

export function AgentSessionsPage() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [width, setWidth] = useState(readStoredWidth);
  const [menu, setMenu] = useState<SessionMenu | null>(null);
  const [renaming, setRenaming] = useState<SessionRecord | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const longPressRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);

  const reload = useCallback(async () => {
    try {
      const [nextSessions, nextInbox] = await Promise.all([fetchSessions("archive=active"), fetchInbox()]);
      setSessions(nextSessions);
      setInbox(nextInbox);
    } catch {
      // Keep the last successful session list if a refresh fails.
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload();
    }, 2500);
    const onVisible = () => {
      if (!document.hidden) void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const unread = await fetchNotifications(true);
        const ids = unread.filter((note) => note.sessionId === sessionId).map((note) => note.id);
        await Promise.all(ids.map((id) => markNotificationRead(id)));
        if (!cancelled) await reload();
      } catch {
        // Opening a session still works if notifications cannot be marked read.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, sessionId]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  const ordered = useMemo(
    () =>
      [...sessions].sort((left, right) => {
        const byActivity = right.lastActivityAt.localeCompare(left.lastActivityAt);
        return byActivity !== 0 ? byActivity : right.id.localeCompare(left.id);
      }),
    [sessions],
  );

  function persistWidth(next: number) {
    const clamped = clampWidth(next);
    setWidth(clamped);
    try {
      localStorage.setItem(WIDTH_KEY, String(clamped));
    } catch {
      // Width still applies for this visit if storage is unavailable.
    }
  }

  function onResizePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    dragRef.current = { startX: event.clientX, startWidth: width };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onResizePointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!dragRef.current) return;
    persistWidth(dragRef.current.startWidth - (event.clientX - dragRef.current.startX));
  }

  function onResizePointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function openMenu(session: SessionRecord, x: number, y: number) {
    const point = menuPosition(x, y);
    setActionError(null);
    setMenu({ session, x: point.x, y: point.y });
  }

  function clearLongPress() {
    if (longPressRef.current != null) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  }

  function onSessionContextMenu(event: ReactMouseEvent<HTMLAnchorElement>, session: SessionRecord) {
    event.preventDefault();
    event.stopPropagation();
    openMenu(session, event.clientX, event.clientY);
  }

  function onSessionPointerDown(event: ReactPointerEvent<HTMLAnchorElement>, session: SessionRecord) {
    if (event.pointerType === "mouse") return;
    clearLongPress();
    const x = event.clientX;
    const y = event.clientY;
    longPressRef.current = window.setTimeout(() => {
      suppressClickRef.current = true;
      openMenu(session, x, y);
    }, LONG_PRESS_MS);
  }

  async function renameSession(event: FormEvent) {
    event.preventDefault();
    if (!renaming) return;
    const nextTitle = renameDraft.trim();
    if (!nextTitle) {
      setActionError("Enter a session name.");
      return;
    }
    try {
      const fresh = await fetchConversation(renaming.id);
      await patchSession(fresh.id, { expectedRevision: fresh.revision, title: nextTitle });
      setRenaming(null);
      setActionError(null);
      await reload();
    } catch {
      setActionError("The session could not be renamed.");
    }
  }

  async function archiveSession(session: SessionRecord) {
    const running = !["idle", "ready"].includes(session.state);
    if (running && !window.confirm("Archive this running session?")) {
      setMenu(null);
      return;
    }
    try {
      const fresh = await fetchConversation(session.id);
      await patchSession(fresh.id, {
        expectedRevision: fresh.revision,
        archived: true,
        confirmArchive: true,
      });
      setMenu(null);
      setActionError(null);
      if (sessionId === session.id) navigate("/sessions");
      await reload();
    } catch {
      setActionError("The session could not be archived.");
    }
  }

  return (
    <section className="agent-sessions-page">
      <div className="agent-sessions-main">
        <SessionPage />
      </div>
      <aside className="agent-sessions-rail" style={{ width }} aria-label="Agent sessions">
        <button
          type="button"
          className="agent-sessions-resize"
          aria-label="Resize session list"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          onPointerCancel={onResizePointerUp}
        />
        <div className="agent-sessions-rail-head">
          <h2>Sessions</h2>
          <button type="button" className="btn-secondary" onClick={() => navigate("/sessions")}>
            <Plus aria-hidden="true" />
            New
          </button>
        </div>
        {actionError && !renaming ? (
          <p className="muted-copy" role="alert">
            {actionError}
          </p>
        ) : null}
        {ordered.length === 0 ? <p className="muted-copy">No agent sessions yet.</p> : null}
        <ul className="agent-sessions-list">
          {ordered.map((session) => {
            const notice = sessionHasNotice(session.id, inbox);
            return (
              <li key={session.id}>
                <NavLink
                  to={`/sessions/${session.id}`}
                  className={sessionId === session.id ? "agent-sessions-item active" : "agent-sessions-item"}
                  onContextMenu={(event) => onSessionContextMenu(event, session)}
                  onPointerDown={(event) => onSessionPointerDown(event, session)}
                  onPointerUp={clearLongPress}
                  onPointerCancel={clearLongPress}
                  onPointerLeave={clearLongPress}
                  onClick={(event) => {
                    if (!suppressClickRef.current) return;
                    event.preventDefault();
                    suppressClickRef.current = false;
                  }}
                >
                  <span className="agent-sessions-item-title">
                    {notice ? <span className="agent-sessions-notice" aria-label="New response" /> : null}
                    <strong>{session.title}</strong>
                  </span>
                  <span className="muted-copy">{formatWhen(session.lastActivityAt)}</span>
                </NavLink>
              </li>
            );
          })}
        </ul>
      </aside>
      {menu ? (
        <div
          className="session-context-menu"
          role="menu"
          aria-label="Session actions"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              navigate(`/sessions/${menu.session.id}`);
              setMenu(null);
            }}
          >
            Open session
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setRenaming(menu.session);
              setRenameDraft(menu.session.title);
              setMenu(null);
            }}
          >
            Rename
          </button>
          <button type="button" role="menuitem" onClick={() => void archiveSession(menu.session)}>
            Archive
          </button>
        </div>
      ) : null}
      {renaming ? (
        <div className="modal-backdrop" role="presentation" onClick={() => setRenaming(null)}>
          <form
            className="modal session-rename-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="rename-session-title"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => void renameSession(event)}
          >
            <h2 id="rename-session-title">Rename session</h2>
            <label>
              Session name
              <input value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)} autoFocus />
            </label>
            {actionError ? (
              <p role="alert">{actionError}</p>
            ) : null}
            <div className="row">
              <button type="button" onClick={() => setRenaming(null)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary">
                Save name
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}
