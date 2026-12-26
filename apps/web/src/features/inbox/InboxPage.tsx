import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { InboxItem } from "@agentator/contracts";
import { fetchChanges, fetchInbox, markNotificationRead } from "../../api/client";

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

export function InboxPage() {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const cursorRef = useRef(0);

  async function load() {
    const next = await fetchInbox();
    setItems(next);
    setLoading(false);
  }

  useEffect(() => {
    void load().catch(() => {
      setError("Inbox could not be loaded.");
      setLoading(false);
    });
    const timer = window.setInterval(() => {
      if (document.hidden) return;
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

  return (
    <section className="stack inbox-stack">
      <h1>Inbox</h1>
      <p>Pending questions, permissions, plan reviews, application approvals, blocked runs, and unread completions. Opening a row never submits an answer.</p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {loading ? <p aria-busy="true">Loading inbox…</p> : null}
      {!loading && items.length === 0 ? <p>No pending inbox items.</p> : null}
      <ul className="device-list">
        {items.map((item) => (
          <li key={item.id}>
            <p>
              {kindLabel(item.kind)} · {item.title}
              {item.unread ? " · unread" : ""}
            </p>
            <p>
              {item.scope === "global" ? "Global" : item.projectName ?? item.projectId ?? "Project"} · {item.sessionTitle}
            </p>
            <p>Blocked reason: {item.blockedReason ?? "none"}</p>
            <p>Issued: {item.issuedAt}</p>
            <div className="row">
              <Link to={item.href}>Open conversation</Link>
              {item.notificationId ? (
                <button
                  type="button"
                  onClick={() => {
                    void markNotificationRead(item.notificationId as string)
                      .then(() => load())
                      .catch(() => setError("The notification could not be marked read."));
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
