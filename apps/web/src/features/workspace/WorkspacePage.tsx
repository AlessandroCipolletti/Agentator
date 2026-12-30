import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FolderGit2, Loader2, MessageSquare, Plus, RefreshCw } from "lucide-react";
import type { FolderInventoryItem, ProjectRecord, QueueCommand, SessionRecord, WorkspaceData } from "@agentator/contracts";
import {
  fetchChanges,
  fetchFolders,
  fetchInbox,
  fetchProjectPage,
  fetchSessionPage,
  fetchSessions,
  fetchWorkspace,
  patchProject,
  queueWorkspaceMutation,
  refreshWorkspace,
} from "../../api/client";
import { useAuth } from "../auth/AuthProvider";
import { sessionStatusLabel } from "../sessions/conversationHelpers";
import { sanitizeCloneUrl } from "../../security/urls";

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

function commandResultSummary(result: Record<string, unknown> | null): string | null {
  if (!result) return null;
  const preferred = ["status", "message", "error", "code", "ok", "count", "path", "relativePath"];
  const parts: string[] = [];
  for (const key of preferred) {
    const value = result[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}: ${String(value)}`);
    }
  }
  if (parts.length > 0) return parts.join(" · ");
  const keys = Object.keys(result);
  return keys.length > 0 ? `Result fields: ${keys.slice(0, 6).join(", ")}` : null;
}

export function WorkspacePage() {
  const { clearPrivateState } = useAuth();
  const cached = readCache();
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(cached?.workspace ?? null);
  const [folders, setFolders] = useState<FolderInventoryItem[]>(cached?.folders ?? []);
  const [cachedAt, setCachedAt] = useState<string | null>(cached?.savedAt ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cached);
  const [cursor, setCursor] = useState(0);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [globalSessions, setGlobalSessions] = useState<SessionRecord[]>([]);
  const [activeSessions, setActiveSessions] = useState<SessionRecord[]>([]);
  const [attentionCount, setAttentionCount] = useState(0);
  const [destination, setDestination] = useState("");
  const [cloneUrl, setCloneUrl] = useState("");
  const [confirmDestination, setConfirmDestination] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [archiveFilter, setArchiveFilter] = useState(() => localStorage.getItem("agentator.sessions.archive") ?? "active");
  const [projectArchive, setProjectArchive] = useState(() => localStorage.getItem("agentator.projects.archive") ?? "active");
  const [projectCursor, setProjectCursor] = useState<string | null>(null);
  const [sessionCursor, setSessionCursor] = useState<string | null>(null);
  const [inventoryRefreshing, setInventoryRefreshing] = useState(false);
  const [inventoryRefreshMessage, setInventoryRefreshMessage] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [nextWorkspace, nextFolders] = await Promise.all([fetchWorkspace(), fetchFolders()]);
      setWorkspace(nextWorkspace);
      setFolders(nextFolders);
      writeCache(nextWorkspace, nextFolders);
      setCachedAt(new Date().toISOString());
      try {
        const page = await fetchProjectPage(projectArchive);
        setProjects(page.items);
        setProjectCursor(page.nextCursor);
      } catch {
        // Keep the last successful project list if this refresh fails.
      }
      try {
        const page = await fetchSessionPage(`global=true&archive=${encodeURIComponent(archiveFilter)}&limit=20`);
        setGlobalSessions(page.items);
        setSessionCursor(page.nextCursor);
      } catch {
        // Keep the last successful global session list if this refresh fails.
      }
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
  }, [archiveFilter, clearPrivateState, projectArchive]);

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

      const reach = nextWorkspace.worker?.reachability ?? "offline";
      if (reach !== "online") {
        setInventoryRefreshMessage("Refresh queued. Waiting for your Mac worker to come online…");
      } else if (refreshCommand && ["claimed", "running", "recovering"].includes(refreshCommand.status)) {
        setInventoryRefreshMessage("Scanning folders on your Mac…");
      } else {
        setInventoryRefreshMessage("Refreshing inventory…");
      }

      await new Promise((resolve) => window.setTimeout(resolve, 800));
    }
    return "timeout";
  }

  async function onRefresh() {
    if (inventoryRefreshing) return;
    setInventoryRefreshing(true);
    setInventoryRefreshMessage("Requesting inventory refresh…");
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
      setInventoryRefreshMessage("Scanning folders on your Mac…");
      const outcome = await waitForInventoryRefresh(baselineRevision, baselineAt);
      if (outcome === "failed") {
        setError("Inventory refresh failed on the worker. Check recent commands in More workspace actions.");
      } else if (outcome === "timeout") {
        setError("Inventory refresh is still running or queued. The list will update when your Mac finishes the scan.");
      }
      await reload();
    } finally {
      setInventoryRefreshing(false);
      setInventoryRefreshMessage(null);
    }
  }

  const reachability = workspace?.worker?.reachability ?? "offline";
  const lastHeartbeat = workspace?.worker?.lastHeartbeatAt ?? null;
  const commands = workspace?.commands ?? [];
  const inventoryAt = workspace?.workspace?.lastInventoryAt ?? cachedAt;
  const overviewSessions = activeSessions.filter((session) => !session.projectId);
  const projectCount = new Set(activeSessions.map((session) => session.projectId).filter((id): id is string => !!id)).size;
  const foldersInSync = folders.length > 0 && folders.every((folder) => folder.status === "available") && reachability === "online";
  const scanLabel =
    reachability === "online"
      ? `Last scanned ${formatRelative(inventoryAt)}`
      : `Cached inventory ${formatRelative(inventoryAt)}`;

  if (loading) {
    return (
      <section aria-busy="true" aria-live="polite">
        <h1>Workspace</h1>
        <p>Loading workspace inventory…</p>
      </section>
    );
  }

  return (
    <section className="workspace-page">
      <header className="workspace-hero">
        <div>
          <h1>Workspace</h1>
          <p className="workspace-subtitle">Manage repositories and conversations on your local Mac.</p>
        </div>
        <Link to="/project" className="btn-primary">
          <Plus aria-hidden="true" />
          New project
        </Link>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {reachability !== "online" && folders.length > 0 ? (
        <div className="notice warn">
          <p>
            Showing last successful inventory while the worker is {reachability}. Inventory last seen: {formatWhen(inventoryAt)}. Cached
            inventory timestamp: {formatWhen(cachedAt)}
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
      <section className="workspace-section" aria-busy={inventoryRefreshing} aria-labelledby="workspace-folders-heading">
        <div className="section-head">
          <div>
            <h2 id="workspace-folders-heading">Local folders</h2>
            <p className="section-hint">
              Use Refresh inventory to rescan Git repositories in the first two folder levels on your Mac. Container folders without their
              own `.git` are skipped. Deleted or moved repos disappear here unless a project still references them.
            </p>
          </div>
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
        {inventoryRefreshMessage ? (
          <p className="inventory-refresh-status" role="status" aria-live="polite">
            <Loader2 className="spinner" aria-hidden="true" />
            {inventoryRefreshMessage}
          </p>
        ) : null}
        <div className="folder-root card">
          <span>
            <FolderGit2 aria-hidden="true" />
            {workspace?.workspace?.displayLabel ?? "Local workspace"}
          </span>
          <span className={`pill ${foldersInSync ? "ok" : reachability === "online" ? "warn" : "err"}`}>
            {foldersInSync ? "In sync" : reachability === "online" ? "Needs review" : "Cached"}
          </span>
        </div>
        {folders.length === 0 ? <p>No folder inventory has been published yet.</p> : null}
        {folders.length > 0 ? (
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
                {folders.map((folder) => (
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
      <details className="more-panel card">
        <summary>More workspace actions</summary>
        <div className="stack">
          <p>
            Worker status: <strong>{reachability}</strong>
            {reachability !== "online" ? ". Last heartbeat is shown; work is not claimed as started while the Mac is offline." : "."}
          </p>
          <p>Last heartbeat: {formatWhen(lastHeartbeat)}</p>
          <p>Queue length: {commands.length}</p>
          <p>Workspace: {workspace?.workspace?.displayLabel ?? "Local workspace"}</p>
          <p>Root reference: {workspace?.workspace?.rootRef ?? "local-workspace"}</p>
          <p>Inventory last seen: {formatWhen(workspace?.workspace?.lastInventoryAt)}</p>
          {cachedAt ? <p>Cached inventory timestamp: {formatWhen(cachedAt)}</p> : null}
          <div className="row">
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={inventoryRefreshing || (reachability === "offline" && !workspace?.worker)}
              aria-busy={inventoryRefreshing}
            >
              {inventoryRefreshing ? "Refreshing…" : "Refresh inventory"}
            </button>
            <button type="button" onClick={() => void reload()}>
              Reload
            </button>
          </div>
          {reachability === "offline" ? (
            <p>Refresh can be queued while the worker is stopped. Execution waits until the worker starts.</p>
          ) : null}
          <h2>Recent commands</h2>
          {commands.length === 0 ? <p>No recent commands.</p> : null}
          <ul className="device-list">
            {commands.map((command: QueueCommand) => {
              const resultSummary = commandResultSummary(command.result);
              return (
                <li key={command.id}>
                  <p>
                    {command.type}: {command.status}
                  </p>
                  {resultSummary ? <p className="muted-copy">{resultSummary}</p> : null}
                </li>
              );
            })}
          </ul>
          <h2>Projects</h2>
          <Link to="/project">Create project</Link>
          <label>
            Project archive filter
            <select
              value={projectArchive}
              onChange={(event) => {
                localStorage.setItem("agentator.projects.archive", event.target.value);
                setProjectArchive(event.target.value);
              }}
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
              <option value="all">All</option>
            </select>
          </label>
          <ul className="device-list">
            {projects.map((project) => (
              <li key={project.id}>
                <Link to={`/project/${project.id}`}>{project.name}</Link>
                <p>Sort: {project.sortOrder}</p>
                {project.roots && project.roots.length > 0 ? (
                  <p>Roots: {project.roots.map((root) => `${root.relativePath}${root.primary ? " (primary)" : ""}`).join(", ")}</p>
                ) : null}
                {project.archivedAt ? <p>Archived. Open the project to restore it.</p> : null}
                {project.brokenRoots ? <p>This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
                {renameId === project.id ? (
                  <label>
                    Rename
                    <input value={renameValue} onChange={(event) => setRenameValue(event.target.value)} />
                  </label>
                ) : null}
                <div className="row">
                  <button
                    type="button"
                    onClick={() => {
                      if (renameId === project.id) {
                        void patchProject(project.id, { expectedRevision: project.revision, name: renameValue })
                          .then(() => {
                            setRenameId(null);
                            return reload();
                          })
                          .catch(() => setError("Project rename could not be saved."));
                        return;
                      }
                      setRenameId(project.id);
                      setRenameValue(project.name);
                    }}
                  >
                    {renameId === project.id ? "Save name" : "Rename"}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void patchProject(project.id, { expectedRevision: project.revision, sortOrder: project.sortOrder - 1 })
                        .then(() => reload())
                        .catch(() => setError("Project reorder could not be saved."))
                    }
                  >
                    Move up
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void patchProject(project.id, { expectedRevision: project.revision, sortOrder: project.sortOrder + 1 })
                        .then(() => reload())
                        .catch(() => setError("Project reorder could not be saved."))
                    }
                  >
                    Move down
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {projectCursor ? (
            <button
              type="button"
              onClick={() => {
                void fetchProjectPage(projectArchive, projectCursor).then((page) => {
                  setProjects((current) => [...current, ...page.items]);
                  setProjectCursor(page.nextCursor);
                });
              }}
            >
              Load more projects
            </button>
          ) : null}
          <h2>Global conversations</h2>
          <Link to="/conversation">New global session</Link>
          <label>
            Archive filter
            <select
              value={archiveFilter}
              onChange={(event) => {
                localStorage.setItem("agentator.sessions.archive", event.target.value);
                setArchiveFilter(event.target.value);
              }}
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
              <option value="all">All</option>
            </select>
          </label>
          <ul className="device-list">
            {globalSessions.map((session) => (
              <li key={session.id}>
                <Link to={`/conversation/${session.id}`}>{session.title}</Link>
                <p>Last activity: {session.lastActivityAt}</p>
              </li>
            ))}
          </ul>
          {sessionCursor ? (
            <button
              type="button"
              onClick={() => {
                void fetchSessionPage(`global=true&archive=${encodeURIComponent(archiveFilter)}&limit=20&after=${encodeURIComponent(sessionCursor)}`).then((page) => {
                  setGlobalSessions((current) => [...current, ...page.items]);
                  setSessionCursor(page.nextCursor);
                });
              }}
            >
              Load more sessions
            </button>
          ) : null}
          <h2>Workspace create and clone</h2>
          <p>Global sessions can create a folder or clone an approved repository into a confined workspace destination. Project agents cannot use this.</p>
          <label>
            Destination
            <input value={destination} onChange={(event) => setDestination(event.target.value)} />
          </label>
          <label>
            Clone URL
            <input value={cloneUrl} onChange={(event) => setCloneUrl(event.target.value)} />
          </label>
          <label>
            <input type="checkbox" checked={confirmDestination} onChange={(event) => setConfirmDestination(event.target.checked)} /> Confirm destination stays under the workspace
          </label>
          <div className="row">
            <button
              type="button"
              disabled={!confirmDestination || destination.trim() === ""}
              onClick={() => {
                void queueWorkspaceMutation("create-folder", { destination })
                  .then(() => reload())
                  .catch(() => setError("Folder create could not be queued. The destination must stay under the workspace."));
              }}
            >
              Create folder
            </button>
            <button
              type="button"
              disabled={!confirmDestination || destination.trim() === ""}
              onClick={() => {
                const safeUrl = sanitizeCloneUrl(cloneUrl);
                if (!safeUrl) {
                  setError("Clone could not be queued. Use an approved HTTPS host and a workspace destination.");
                  return;
                }
                void queueWorkspaceMutation("clone", { destination, url: safeUrl })
                  .then(() => reload())
                  .catch(() => setError("Clone could not be queued. Use an approved HTTPS host and a workspace destination."));
              }}
            >
              Clone repository
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}
