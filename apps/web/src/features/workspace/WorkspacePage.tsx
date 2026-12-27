import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { FolderInventoryItem, ProjectRecord, QueueCommand, SessionRecord, WorkspaceData } from "@agentator/contracts";
import { fetchChanges, fetchFolders, fetchProjectPage, fetchSessionPage, fetchWorkspace, patchProject, queueWorkspaceMutation, refreshWorkspace } from "../../api/client";
import { useAuth } from "../auth/AuthProvider";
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
  const [destination, setDestination] = useState("");
  const [cloneUrl, setCloneUrl] = useState("");
  const [confirmDestination, setConfirmDestination] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [archiveFilter, setArchiveFilter] = useState(() => localStorage.getItem("agentator.sessions.archive") ?? "active");
  const [projectArchive, setProjectArchive] = useState(() => localStorage.getItem("agentator.projects.archive") ?? "active");
  const [projectCursor, setProjectCursor] = useState<string | null>(null);
  const [sessionCursor, setSessionCursor] = useState<string | null>(null);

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

  async function onRefresh() {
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
    await reload();
  }

  const reachability = workspace?.worker?.reachability ?? "offline";
  const lastHeartbeat = workspace?.worker?.lastHeartbeatAt ?? null;
  const commands = workspace?.commands ?? [];

  if (loading) {
    return (
      <section aria-busy="true" aria-live="polite">
        <h1>Workspace</h1>
        <p>Loading workspace inventory…</p>
      </section>
    );
  }

  return (
    <section className="stack">
      <h1>Workspace</h1>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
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
      {reachability !== "online" && folders.length > 0 ? <p>Showing last successful inventory while the worker is {reachability}.</p> : null}
      <div className="row">
        <button type="button" onClick={() => void onRefresh()} disabled={reachability === "offline" && !workspace?.worker}>
          Refresh inventory
        </button>
        <button type="button" onClick={() => void reload()}>
          Reload
        </button>
      </div>
      {reachability === "offline" ? (
        <p>Refresh can be queued while the worker is stopped. Execution waits until the worker starts.</p>
      ) : null}
      <h2>Folders</h2>
      {folders.length === 0 ? <p>No folder inventory has been published yet.</p> : null}
      <ul className="device-list">
        {folders.map((folder) => (
          <li key={folder.stableRootId}>
            <p>{folder.relativePath}</p>
            <p>Status: {folder.status}</p>
            {folder.gitBranch ? <p>Branch: {folder.gitBranch}</p> : null}
            {folder.gitRemoteAlias ? <p>Remote: {folder.gitRemoteAlias}</p> : null}
            {folder.status === "unavailable" ? <p>This folder is a broken scope. The nearest parent is not used as a fallback.</p> : null}
          </li>
        ))}
      </ul>
      <h2>Recent commands</h2>
      <ul className="device-list">
        {commands.map((command: QueueCommand) => (
          <li key={command.id}>
            <p>
              {command.type}: {command.status}
            </p>
            {command.result ? <p>{JSON.stringify(command.result)}</p> : null}
          </li>
        ))}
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
    </section>
  );
}
