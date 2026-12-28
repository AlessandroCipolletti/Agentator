import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  CircleHelp,
  FileText,
  PauseCircle,
  ShieldAlert,
} from "lucide-react";
import type { InboxItem } from "@agentator/contracts";
import { fetchChanges, fetchInbox, fetchNotifications, markNotificationRead } from "../../api/client";

type InboxFilter = "all" | "attention" | "completed";
type InboxGroup = "response" | "failure" | "completion";

const RESPONSE_KINDS = new Set(["question", "permission", "plan_review", "workflow_approval"]);
const FAILURE_KINDS = new Set(["blocked", "failed"]);

function kindLabel(kind: InboxItem["kind"]): string {
  if (kind === "plan_review") return "Plan review";
  if (kind === "question") return "Question";
  if (kind === "permission") return "Permission";
  if (kind === "completion") return "Completion";
  if (kind === "failed") return "Failed";
  if (kind === "blocked") return "Blocked";
  if (kind === "workflow_approval") return "Application approval";
  return kind;
}

function groupFor(item: InboxItem): InboxGroup {
  if (RESPONSE_KINDS.has(item.kind)) return "response";
  if (item.kind === "completion") return "completion";
  if (FAILURE_KINDS.has(item.kind)) return "failure";
  return "failure";
}

function rowTitle(item: InboxItem): string {
  if (item.kind === "question") return "Clarification needed";
  if (item.kind === "permission") return "Command approval";
  if (item.kind === "plan_review") return "Plan review";
  if (item.kind === "workflow_approval") return "Application approval";
  if (item.kind === "blocked" && item.blockedReason === "quota_blocked") return "Credential quota reached";
  if (item.kind === "blocked" && item.blockedReason === "rehydration_required") return "Rehydration required";
  if (item.kind === "blocked" && item.blockedReason === "worker offline") return "Worker offline";
  if (item.kind === "blocked" && item.blockedReason === "dirty_baseline") return "Dirty baseline";
  if (item.kind === "blocked" && item.blockedReason === "needs_recovery") return "Recovery needed";
  if (item.kind === "failed") return item.title || "Run failed";
  if (item.kind === "completion") return item.title || "Build completed";
  return item.title || kindLabel(item.kind);
}

function actionLabel(group: InboxGroup): string {
  if (group === "response") return "Open request";
  if (group === "completion") return "View summary";
  return "View session";
}

function formatWhen(value: string): string {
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

function RowIcon({ item }: { item: InboxItem }) {
  if (item.kind === "question") return <CircleHelp aria-hidden="true" />;
  if (item.kind === "permission") return <ShieldAlert aria-hidden="true" />;
  if (item.kind === "plan_review") return <FileText aria-hidden="true" />;
  if (item.kind === "workflow_approval") return <Check aria-hidden="true" />;
  if (item.kind === "completion") return <CheckCircle2 aria-hidden="true" />;
  if (item.kind === "failed") return <CircleAlert aria-hidden="true" />;
  return <PauseCircle aria-hidden="true" />;
}

export function InboxPage() {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [markingAll, setMarkingAll] = useState(false);
  const [markingId, setMarkingId] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const cursorReadyRef = useRef(false);
  const loadGenRef = useRef(0);

  async function load() {
    const gen = ++loadGenRef.current;
    const next = await fetchInbox();
    if (gen !== loadGenRef.current) return;
    setItems(next);
    setLoading(false);
  }

  useEffect(() => {
    void load().catch(() => {
      setError("Inbox could not be loaded.");
      setLoading(false);
    });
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
          if (changes.items.length > 0 || changes.resyncRequired) {
            return load();
          }
          return undefined;
        })
        .catch(() => load().catch(() => undefined));
    }, 2500);
    const catchUp = () => {
      if (document.visibilityState === "visible") void load().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("focus", catchUp);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("focus", catchUp);
    };
  }, []);

  const grouped = useMemo(() => {
    const response = items.filter((item) => groupFor(item) === "response");
    const failure = items.filter((item) => groupFor(item) === "failure");
    const completion = items.filter((item) => groupFor(item) === "completion");
    return { response, failure, completion };
  }, [items]);

  const visible = {
    response: filter === "completed" ? [] : grouped.response,
    failure: filter === "completed" ? [] : grouped.failure,
    completion: filter === "attention" ? grouped.completion.filter((item) => item.unread) : grouped.completion,
  };
  const visibleCount = visible.response.length + visible.failure.length + visible.completion.length;
  const unreadNotificationIds = items.filter((item) => item.unread && item.notificationId).map((item) => item.notificationId as string);

  async function markRead(notificationId: string) {
    if (markingAll || markingId) return;
    setMarkingId(notificationId);
    try {
      await markNotificationRead(notificationId);
      await load();
    } finally {
      setMarkingId(null);
    }
  }

  async function markAllRead() {
    if (markingAll || markingId) return;
    setMarkingAll(true);
    try {
      const unread = await fetchNotifications(true);
      const ids = [...new Set([...unread.map((note) => note.id), ...unreadNotificationIds])];
      let next = 0;
      async function worker() {
        while (next < ids.length) {
          const id = ids[next];
          next += 1;
          if (id) await markNotificationRead(id);
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, ids.length) }, () => worker()));
      setError(null);
      await load();
    } catch {
      setError("Notifications could not be marked read.");
    } finally {
      setMarkingAll(false);
    }
  }

  function renderSection(title: string, group: InboxGroup, rows: InboxItem[], pendingLabel?: string) {
    if (rows.length === 0) return null;
    return (
      <section className="inbox-section">
        <header className="inbox-section-head">
          <h2>{title}</h2>
          {pendingLabel ? <span className="pill warn">{pendingLabel}</span> : null}
        </header>
        <ul className="inbox-list">
          {rows.map((item) => (
            <li key={item.id} className="inbox-row">
              <span className={`inbox-icon inbox-icon-${group}`} aria-hidden="true">
                <RowIcon item={item} />
              </span>
              <div className="inbox-copy">
                <Link to={item.href} className="inbox-copy-link">
                  <p className="inbox-title">
                    {rowTitle(item)}
                    {item.unread ? " · unread" : ""}
                  </p>
                  <p className="inbox-meta">
                    {item.sessionTitle} · {item.scope === "global" ? "Global" : item.projectName ?? item.projectId ?? "Project"} ·{" "}
                    {formatWhen(item.issuedAt)}
                  </p>
                </Link>
                <details className="inbox-details">
                  <summary>Item details</summary>
                  <p className="inbox-meta">{kindLabel(item.kind)}</p>
                  <p className="inbox-meta">Issued: {item.issuedAt}</p>
                  {group !== "completion" ? <p className="inbox-meta">Blocked reason: {item.blockedReason ?? "none"}</p> : null}
                  {item.title && item.title !== rowTitle(item) ? <p className="inbox-meta">{item.title}</p> : null}
                </details>
              </div>
              <div className="inbox-actions">
                <Link to={item.href} className={group === "response" ? "btn-primary" : "btn-secondary"}>
                  {actionLabel(group)}
                  <ArrowRight aria-hidden="true" />
                </Link>
                {item.notificationId ? (
                  <button
                    type="button"
                    disabled={markingAll || markingId === item.notificationId}
                    onClick={() => {
                      void markRead(item.notificationId as string).catch(() => setError("The notification could not be marked read."));
                    }}
                  >
                    Mark read
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <section className="inbox-page">
      <header className="workspace-hero">
        <div>
          <h1>Inbox</h1>
          <p className="workspace-subtitle">Requests and important updates from all projects.</p>
        </div>
        <button type="button" className="btn-primary" disabled={markingAll} onClick={() => void markAllRead()}>
          <Check aria-hidden="true" />
          {markingAll ? "Marking read…" : "Mark all read"}
        </button>
      </header>
      <p className="muted-copy">
        Pending questions, permissions, plan reviews, application approvals, blocked runs, and unread completions. Opening a row never submits an answer.
      </p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <div className="inbox-filters" role="tablist" aria-label="Inbox filters">
        {(
          [
            ["all", "All"],
            ["attention", "Needs attention"],
            ["completed", "Completed"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={filter === value}
            className={filter === value ? "inbox-filter selected" : "inbox-filter"}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {loading ? <p aria-busy="true">Loading inbox…</p> : null}
      {!loading && items.length === 0 ? <p>No pending inbox items.</p> : null}
      {!loading && items.length > 0 && visibleCount === 0 ? <p>No inbox items match this filter.</p> : null}
      {renderSection("Requires your response", "response", visible.response, `${visible.response.length} pending`)}
      {renderSection("Paused & failed", "failure", visible.failure)}
      {renderSection("Recent completions", "completion", visible.completion)}
    </section>
  );
}
