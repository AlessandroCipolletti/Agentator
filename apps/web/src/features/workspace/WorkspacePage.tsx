import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { scrollAppPageToTop } from "../../app/navigationScroll";
import { FolderGit2, Loader2, MessageSquare, Plus, RefreshCw } from "lucide-react";
import type { FolderInventoryItem, QueueCommand, SessionRecord, WorkspaceData } from "@agentator/contracts";
import {
  fetchChanges,
  fetchFolders,
  fetchInbox,
  fetchSessions,
  fetchWorkspace,
  refreshWorkspace,
} from "../../api/client";
import { useAuth } from "../auth/AuthProvider";
import { sessionStatusLabel } from "../sessions/conversationHelpers";

const CACHE_KEY = "agentator.workspace.cache";

type CachedInventory = {
  savedAt: string;
  workspace: WorkspaceData;
  folders: FolderInventoryItem[];
};

function readCache(): CachedInventory | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? (JSON.parse(raw) as CachedInventory) : null;
  } catch {
    return null;
  }
}

function writeCache(workspace: WorkspaceData, folders: FolderInventoryItem[]): void {
  const payload: CachedInventory = { savedAt: new Date().toISOString(), workspace, folders };
  localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function formatRelative(value: string | null | undefined): string {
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

function folderName(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
}

function folderMatchesRepositoryQuery(folder: FolderInventoryItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const name = folderName(folder.relativePath).toLowerCase();
  const path = folder.relativePath.toLowerCase();
  return name.includes(needle) || path.includes(needle);
}

function inboxAttentionCount(items: { unread: boolean; kind: string }[]): number {
  return items.filter((item) => item.unread || ["question", "permission", "plan_review", "workflow_approval", "blocked", "failed"].includes(item.kind)).length;
}

function latestInventoryRefreshCommand(commands: QueueCommand[]): QueueCommand | null {
  let latest: QueueCommand | null = null;
  for (const command of commands) {
    if (command.type !== "inventory.refresh") continue;
    if (!latest || command.sequence > latest.sequence) latest = command;
  }
  return latest;
}

function inventoryRefreshFinished(revision: number, lastAt: string | null, baselineRevision: number, baselineAt: string | null): boolean {
  if (revision > baselineRevision) return true;
  if (baselineAt !== lastAt && lastAt) return true;
  return false;
}

export function WorkspacePage() {
  const location = useLocation();
  const { clearPrivateState } = useAuth();
  const cached = readCache();
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(cached?.workspace ?? null);
  const [folders, setFolders] = useState<FolderInventoryItem[]>(cached?.folders ?? []);
  const [cachedAt, setCachedAt] = useState<string | null>(cached?.savedAt ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cached);
  const [cursor, setCursor] = useState(0);
  const [activeSessions, setActiveSessions] = useState<SessionRecord[]>([]);
  const [attentionCount, setAttentionCount] = useState(0);
  const [inventoryRefreshing, setInventoryRefreshing] = useState(false);
  const [repositoryQuery, setRepositoryQuery] = useState("");

  useLayoutEffect(() => {
    scrollAppPageToTop();
    requestAnimationFrame(() => scrollAppPageToTop());
  }, [location.key]);

  const reload = useCallback(async () => {
    try {
      const [nextWorkspace, nextFolders] = await Promise.all([fetchWorkspace(), fetchFolders()]);
      setWorkspace(nextWorkspace);
      setFolders(nextFolders);
      writeCache(nextWorkspace, nextFolders);
      setCachedAt(new Date().toISOString());
      try {
        setActiveSessions(await fetchSessions("archive=active"));
      } catch {
        // Keep the last successful active-session count if this refresh fails.
      }
      try {
        setAttentionCount(inboxAttentionCount(await fetchInbox()));
      } catch {
        // Keep the last successful attention count if inbox cannot be loaded.
      }
      setError(null);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      if (status === 401) {
        clearPrivateState();
        return;
      }
      setError("Workspace inventory is unavailable. Showing the last cached inventory if one exists.");
    } finally {
      setLoading(false);
    }
  }, [clearPrivateState]);

  useEffect(() => {
    void reload();
    const poll = () => {
      if (document.hidden) return;
      void (async () => {
        try {
          const changes = await fetchChanges(cursor);
          if (changes.resyncRequired) {
            setCursor(changes.nextCursor);
          } else if (changes.items.length > 0) {
            setCursor(changes.nextCursor);
          }
        } catch {
          // workspace reload below still runs
        }
        await reload();
      })();
    };
    const timer = window.setInterval(poll, 2500);
    const onVisible = () => {
      if (!document.hidden) void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [cursor, reload]);

  async function waitForInventoryRefresh(baselineRevision: number, baselineAt: string | null): Promise<"updated" | "failed" | "timeout"> {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const [nextWorkspace, nextFolders] = await Promise.all([fetchWorkspace(), fetchFolders()]);
      setWorkspace(nextWorkspace);
      setFolders(nextFolders);
      writeCache(nextWorkspace, nextFolders);
      setCachedAt(new Date().toISOString());

      const revision = nextWorkspace.workspace?.inventoryRevision ?? 0;
      const lastAt = nextWorkspace.workspace?.lastInventoryAt ?? null;
      if (inventoryRefreshFinished(revision, lastAt, baselineRevision, baselineAt)) {
        return "updated";
      }

      const refreshCommand = latestInventoryRefreshCommand(nextWorkspace.commands);
      if (refreshCommand && ["succeeded", "failed", "rejected", "cancelled"].includes(refreshCommand.status)) {
        return refreshCommand.status === "succeeded" ? "updated" : "failed";
      }

      await new Promise((resolve) => window.setTimeout(resolve, 800));
    }
    return "timeout";
  }

  async function onRefresh() {
    if (inventoryRefreshing) return;
    setInventoryRefreshing(true);
    setError(null);
    const baselineRevision = workspace?.workspace?.inventoryRevision ?? 0;
    const baselineAt = workspace?.workspace?.lastInventoryAt ?? null;
    try {
      try {
        await refreshWorkspace(workspace?.workspace?.inventoryRevision);
      } catch (caught) {
        const status = (caught as Error & { status?: number }).status;
        if (status !== 409) {
          setError("Inventory refresh could not be queued.");
          return;
        }
        const latest = await fetchWorkspace();
        await refreshWorkspace(latest.workspace?.inventoryRevision);
      }
      const outcome = await waitForInventoryRefresh(baselineRevision, baselineAt);
      if (outcome === "failed") {
        setError("Inventory refresh failed on the worker.");
      } else if (outcome === "timeout") {
        setError("Inventory refresh is still running or queued. The list will update when your Mac finishes the scan.");
      }
      await reload();
    } finally {
      setInventoryRefreshing(false);
    }
  }

  const reachability = workspace?.worker?.reachability ?? "offline";
  const inventoryAt = workspace?.workspace?.lastInventoryAt ?? cachedAt;
  const overviewSessions = activeSessions.filter((session) => !session.projectId);
  const projectCount = new Set(activeSessions.map((session) => session.projectId).filter((id): id is string => !!id)).size;
  const scanLabel =
    reachability === "online"
      ? `Last scanned ${formatRelative(inventoryAt)}`
      : `Cached inventory ${formatRelative(inventoryAt)}`;
  const filteredFolders = useMemo(
    () => folders.filter((folder) => folderMatchesRepositoryQuery(folder, repositoryQuery)),
    [folders, repositoryQuery],
  );
  const repositoryFilterActive = repositoryQuery.trim().length > 0;

  if (loading) {
    return (
      <section className="workspace-page" aria-busy="true" aria-live="polite">
        <p>Loading workspace inventory…</p>
      </section>
    );
  }

  return (
    <section className="workspace-page">
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {reachability !== "online" && folders.length > 0 ? (
        <div className="notice warn">
          <p>
            Showing last successful inventory while the worker is {reachability}. Inventory last seen: {formatWhen(inventoryAt)}. Cached inventory timestamp:{" "}
            {formatWhen(cachedAt)}
          </p>
        </div>
      ) : null}
      <div className="summary-grid">
        <article className="card summary-card">
          <p className="summary-label">Local repositories</p>
          <p className="summary-value">{folders.length}</p>
          <p className="summary-meta">{scanLabel}</p>
        </article>
        <article className="card summary-card">
          <p className="summary-label">Active sessions</p>
          <p className="summary-value">{activeSessions.length}</p>
          <p className="summary-meta">
            {projectCount === 0 ? "Workspace conversations only" : projectCount === 1 ? "Across 1 project" : `Across ${projectCount} projects`}
          </p>
        </article>
        <Link to="/inbox" className="card summary-card summary-link">
          <p className="summary-label">Needs attention</p>
          <p className="summary-value">{attentionCount}</p>
          <p className="summary-meta">Awaiting your response</p>
        </Link>
      </div>
      <section className="workspace-section" aria-busy={inventoryRefreshing} aria-label="Repositories">
        <div className="section-head workspace-folders-head">
          {folders.length > 0 ? (
            <div className="workspace-repository-search">
              <input
                id="workspace-repository-filter"
                type="search"
                value={repositoryQuery}
                onChange={(event) => setRepositoryQuery(event.target.value)}
                placeholder="Search repositories"
                aria-label="Search repositories"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          ) : null}
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void onRefresh()}
            disabled={inventoryRefreshing || (reachability === "offline" && !workspace?.worker)}
            aria-busy={inventoryRefreshing}
          >
            {inventoryRefreshing ? <Loader2 className="spinner" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
            {inventoryRefreshing ? "Refreshing…" : "Refresh inventory"}
          </button>
        </div>
        {folders.length === 0 ? <p>No folder inventory has been published yet.</p> : null}
        {folders.length > 0 && repositoryFilterActive && filteredFolders.length === 0 ? (
          <p>No repositories match “{repositoryQuery.trim()}”.</p>
        ) : null}
        {filteredFolders.length > 0 ? (
          <div className={inventoryRefreshing ? "table-wrap inventory-table-busy" : "table-wrap"}>
            <table className="table">
              <thead>
                <tr>
                  <th>Repository</th>
                  <th>Local path</th>
                  <th>Inventory time</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredFolders.map((folder) => (
                  <tr key={folder.stableRootId}>
                    <td>
                      <span className="folder-name">
                        <FolderGit2 aria-hidden="true" />
                        {folderName(folder.relativePath)}
                      </span>
                    </td>
                    <td>{folder.relativePath}</td>
                    <td>{formatRelative(inventoryAt)}</td>
                    <td>
                      <span className={`pill ${folder.status === "available" ? "ok" : "err"}`}>
                        {folder.status === "available" ? "Available" : "Unavailable"}
                      </span>
                      {folder.status === "unavailable" ? <p>This folder is a broken scope. The nearest parent is not used as a fallback.</p> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
      <section className="workspace-section">
        <div className="section-head">
          <h2>Workspace conversations</h2>
          <Link to="/conversation" className="btn-secondary">
            <Plus aria-hidden="true" />
            New conversation
          </Link>
        </div>
        {overviewSessions.length === 0 ? <p>No workspace conversations yet.</p> : null}
        <ul className="conversation-list">
          {overviewSessions.map((session) => (
            <li key={session.id}>
              <Link to={`/conversation/${session.id}`} className="conversation-row">
                <span className="conversation-icon" aria-hidden="true">
                  <MessageSquare />
                </span>
                <span>
                  <strong>{session.title}</strong>
                  <span>{sessionStatusLabel(session, reachability, false)}</span>
                </span>
                <span className="conversation-when">{formatRelative(session.lastActivityAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </section>
  );
}