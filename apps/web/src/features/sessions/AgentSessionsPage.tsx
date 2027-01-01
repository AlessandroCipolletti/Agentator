import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { NavLink, useNavigate, useParams } from "react-router-dom";
import { Plus } from "lucide-react";
import type { InboxItem, SessionRecord } from "@agentator/contracts";
import { fetchInbox, fetchNotifications, fetchSessions, markNotificationRead } from "../../api/client";
import { SessionPage } from "./SessionPage";

const WIDTH_KEY = "agentator.sessions.railWidth";
const DEFAULT_WIDTH = 200;
const MIN_WIDTH = 160;
const MAX_WIDTH = 480;
const ATTENTION_KINDS = new Set(["question", "permission", "plan_review", "workflow_approval", "blocked", "failed"]);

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

export function AgentSessionsPage() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [width, setWidth] = useState(readStoredWidth);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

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
        {ordered.length === 0 ? <p className="muted-copy">No agent sessions yet.</p> : null}
        <ul className="agent-sessions-list">
          {ordered.map((session) => {
            const notice = sessionHasNotice(session.id, inbox);
            return (
              <li key={session.id}>
                <NavLink
                  to={`/sessions/${session.id}`}
                  className={sessionId === session.id ? "agent-sessions-item active" : "agent-sessions-item"}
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
    </section>
  );
}
