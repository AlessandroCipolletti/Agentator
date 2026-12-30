import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FolderGit2, Plus, Settings2 } from "lucide-react";
import type { CapabilityCatalogue, FolderInventoryItem, ProjectRecord, SessionRecord, WorkspaceData } from "@agentator/contracts";
import {
  createProject,
  fetchCapabilities,
  fetchChanges,
  fetchFolders,
  fetchProject,
  fetchSessionPage,
  fetchWorkspace,
  patchProject,
  patchSession,
} from "../../api/client";

const ARCHIVE_KEY = "agentator.sessions.archive";

function readArchiveFilter(): string {
  return localStorage.getItem(ARCHIVE_KEY) ?? "active";
}

function folderName(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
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

function sessionStatus(session: SessionRecord): string {
  if (session.archivedAt) return "Archived";
  if (session.state === "paused") return "Paused";
  if (session.state === "running") return "Running";
  if (session.state === "queued") return "Queued";
  if (session.state === "quota_blocked") return "Quota blocked";
  if (["waiting_interaction", "awaiting_answer", "awaiting_permission", "awaiting_plan_review"].includes(session.state)) {
    return session.state === "awaiting_answer" ? "Needs answer" : "Waiting";
  }
  if ((session.state === "idle" || session.state === "ready") && (session.completedCount ?? 0) > 0) return "Completed";
  if (session.state === "idle" || session.state === "ready") return "Idle";
  return session.state;
}

function statusClass(label: string): string {
  if (label === "Running" || label === "Completed" || label === "Idle") return "ok";
  if (label === "Paused" || label === "Waiting" || label === "Needs answer" || label === "Queued" || label === "Quota blocked") return "warn";
  if (label === "Archived") return "";
  return "err";
}

function accessLabel(access: "read_write" | "read_only" | undefined, included: boolean): string {
  if (!included) return "Not included";
  return access === "read_only" ? "Read only" : "Read / write";
}

export function ProjectPage() {
  const { projectId } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const [folders, setFolders] = useState<FolderInventoryItem[]>([]);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instruction, setInstruction] = useState("");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("");
  const [concurrency, setConcurrency] = useState("");
  const [selected, setSelected] = useState<Record<string, "read_write" | "read_only">>({});
  const [primaryId, setPrimaryId] = useState("");
  const [sortOrder, setSortOrder] = useState("0");
  const [archiveFilter, setArchiveFilter] = useState(readArchiveFilter);
  const [error, setError] = useState<string | null>(null);
  const [cachedAt, setCachedAt] = useState<string | null>(null);
  const [sessionCursor, setSessionCursor] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const cursorRef = useRef(0);
  const loadedMoreRef = useRef(false);
  const scopeView = search.get("view") === "scope";

  useEffect(() => {
    if (search.get("tab") === "archived" && archiveFilter !== "archived") {
      localStorage.setItem(ARCHIVE_KEY, "archived");
      setArchiveFilter("archived");
    }
  }, [archiveFilter, search]);

  useEffect(() => {
    void (async () => {
      try {
        const items = await fetchFolders();
        setFolders(items);
        const savedAt = new Date().toISOString();
        setCachedAt(savedAt);
        const raw = localStorage.getItem("agentator.workspace.cache");
        const cached = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        localStorage.setItem("agentator.workspace.cache", JSON.stringify({ ...cached, savedAt, folders: items }));
      } catch {
        const raw = localStorage.getItem("agentator.workspace.cache");
        if (raw) {
          const cached = JSON.parse(raw) as { savedAt?: string; folders?: FolderInventoryItem[] };
          setFolders(cached.folders ?? []);
          setCachedAt(cached.savedAt ?? null);
        }
      }
    })();
    void fetchCapabilities()
      .then(setCatalogue)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (projectId) return;
    setProject(null);
    setSessions([]);
    setName("");
    setDescription("");
    setInstruction("");
    setModel("");
    setMode("");
    setConcurrency("");
    setSelected({});
    setPrimaryId("");
    setSortOrder("0");
    setError(null);
    setSessionCursor(null);
    loadedMoreRef.current = false;
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    setProject(null);
    setSessions([]);
    setError(null);
    setQuery("");
    setStatusFilter("all");
    loadedMoreRef.current = false;
    void fetchProject(projectId)
      .then((loaded) => {
        setProject(loaded);
        setName(loaded.name);
        setDescription(loaded.description ?? "");
        setInstruction(loaded.defaults?.instruction ?? "");
        setModel(loaded.defaults?.model ?? "");
        setMode(loaded.defaults?.mode ?? "");
        setConcurrency(loaded.defaults?.concurrency == null ? "" : String(loaded.defaults.concurrency));
        setSortOrder(String(loaded.sortOrder));
        const next: Record<string, "read_write" | "read_only"> = {};
        for (const root of loaded.roots ?? []) {
          next[root.folderId] = root.access;
          if (root.primary) setPrimaryId(root.folderId);
        }
        setSelected(next);
      })
      .catch(() => setError("Project could not be loaded."));
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    loadedMoreRef.current = false;
    void fetchSessionPage(`projectId=${projectId}&archive=${archiveFilter}&limit=20`)
      .then((listed) => {
        setSessions(listed.items);
        setSessionCursor(listed.nextCursor);
      })
      .catch(() => setError("Project sessions could not be loaded."));
  }, [projectId, archiveFilter]);

  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setDescription(project.description ?? "");
    setInstruction(project.defaults?.instruction ?? "");
    setModel(project.defaults?.model ?? "");
    setMode(project.defaults?.mode ?? "");
    setConcurrency(project.defaults?.concurrency == null ? "" : String(project.defaults.concurrency));
    setSortOrder(String(project.sortOrder));
    const next: Record<string, "read_write" | "read_only"> = {};
    for (const root of project.roots ?? []) {
      next[root.folderId] = root.access;
      if (root.primary) setPrimaryId(root.folderId);
    }
    setSelected(next);
  }, [project?.id, project?.revision]);

  useEffect(() => {
    const loadWorkspace = () =>
      fetchWorkspace()
        .then(setWorkspace)
        .catch(() => undefined);
    void loadWorkspace();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadWorkspace();
    }, 4000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!projectId) return;
    const refresh = () => {
      void fetchProject(projectId)
        .then((loaded) => {
          setProject((current) => {
            if (current && current.revision === loaded.revision) return current;
            return loaded;
          });
        })
        .catch(() => undefined);
      void fetchSessionPage(`projectId=${projectId}&archive=${archiveFilter}&limit=20`)
        .then((listed) => {
          setSessions((current) => {
            if (!loadedMoreRef.current || current.length <= listed.items.length) return listed.items;
            const firstIds = new Set(listed.items.map((item) => item.id));
            return [...listed.items, ...current.filter((item) => !firstIds.has(item.id))];
          });
          if (!loadedMoreRef.current) setSessionCursor(listed.nextCursor);
        })
        .catch(() => undefined);
    };
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          if (changes.items.length > 0 || changes.resyncRequired) {
            refresh();
          }
        })
        .catch(() => refresh());
    }, 2500);
    const catchUp = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("focus", catchUp);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("focus", catchUp);
    };
  }, [projectId, archiveFilter]);

  function toggle(folder: FolderInventoryItem) {
    if (folder.status !== "available" && !selected[folder.id]) return;
    setSelected((current) => {
      const next = { ...current };
      if (next[folder.id]) {
        delete next[folder.id];
        if (primaryId === folder.id) setPrimaryId("");
      } else {
        next[folder.id] = "read_write";
        if (!primaryId) setPrimaryId(folder.id);
      }
      return next;
    });
  }

  function choosePrimary(folder: FolderInventoryItem) {
    if (folder.status !== "available") return;
    setSelected((current) => ({ ...current, [folder.id]: "read_write" }));
    setPrimaryId(folder.id);
  }

  async function save() {
    const primaryFolder = browserFolders.find((folder) => folder.id === primaryId);
    if (!primaryId || !primaryFolder || primaryFolder.status !== "available") {
      setError("Project could not be saved. Check that exactly one writable primary root is selected.");
      return;
    }
    const blockedRoots = browserFolders.filter((folder) => selected[folder.id] && folder.status !== "available");
    if (blockedRoots.length > 0) {
      setError("Project could not be saved. Unavailable folders cannot stay selected as roots.");
      return;
    }
    const roots = Object.entries(selected).map(([folderId, access]) => ({
      folderId,
      access: folderId === primaryId ? "read_write" : access,
      primary: folderId === primaryId,
    }));
    const body = {
      name,
      description,
      instruction,
      primaryFolderId: primaryId,
      ...(project || sortOrder !== "" ? { sortOrder: Number(sortOrder) || 0 } : {}),
      defaults: {
        instruction: instruction || null,
        model: model || null,
        mode: mode || null,
        concurrency: concurrency === "" ? null : Number(concurrency),
      },
      roots,
    };
    try {
      const saved = project
        ? await patchProject(project.id, { ...body, expectedRevision: project.revision })
        : await createProject(body);
      navigate(`/project/${saved.id}`);
      setProject(saved);
      setError(null);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Project could not be saved (${reason}).` : "Project could not be saved. Check that exactly one writable primary root is selected.");
    }
  }

  async function setArchived(archived: boolean) {
    if (!project) return;
    try {
      const saved = await patchProject(project.id, { expectedRevision: project.revision, archived });
      setProject(saved);
      setError(null);
    } catch {
      setError("Project archive could not be updated.");
    }
  }

  async function loadMoreSessions() {
    if (!projectId || !sessionCursor) return;
    const listed = await fetchSessionPage(`projectId=${projectId}&archive=${archiveFilter}&limit=20&after=${encodeURIComponent(sessionCursor)}`);
    loadedMoreRef.current = true;
    setSessions((current) => [...current, ...listed.items]);
    setSessionCursor(listed.nextCursor);
  }

  async function setSessionArchived(session: SessionRecord, archived: boolean) {
    try {
      await patchSession(session.id, {
        expectedRevision: session.revision,
        archived,
        ...(archived ? { confirmArchive: true } : {}),
      });
      if (!projectId) return;
      loadedMoreRef.current = false;
      const listed = await fetchSessionPage(`projectId=${projectId}&archive=${archiveFilter}&limit=20`);
      setSessions(listed.items);
      setSessionCursor(listed.nextCursor);
      setError(null);
    } catch {
      setError(archived ? "Session could not be archived." : "Session could not be restored.");
    }
  }

  function setTab(next: "active" | "archived") {
    localStorage.setItem(ARCHIVE_KEY, next);
    setArchiveFilter(next);
    const params = new URLSearchParams(search);
    params.delete("view");
    if (next === "archived") params.set("tab", "archived");
    else params.delete("tab");
    setSearch(params, { replace: true });
  }

  const browserFolders = [...folders];
  for (const root of project?.roots ?? []) {
    if (!browserFolders.some((folder) => folder.id === root.folderId)) {
      browserFolders.push({
        id: root.folderId,
        stableRootId: root.stableRootId ?? root.folderId,
        relativePath: root.relativePath,
        gitBranch: null,
        gitRemoteAlias: null,
        status: root.status === "available" ? "available" : "unavailable",
        inventoryRevision: 0,
      });
    }
  }
  const selectedIds = Object.keys(selected);
  const unavailableSelected = browserFolders.filter((folder) => selected[folder.id] && folder.status !== "available");
  const canStartSession = !!project && !project.brokenRoots && unavailableSelected.length === 0 && project.archivedAt === null;
  const selectedRoots = browserFolders.filter((folder) => selected[folder.id]);
  const visibleSessions = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions.filter((session) => {
      const status = sessionStatus(session);
      if (statusFilter !== "all" && status !== statusFilter) return false;
      if (!needle) return true;
      return (
        session.title.toLowerCase().includes(needle) ||
        (session.model ?? "").toLowerCase().includes(needle) ||
        (session.currentModel ?? "").toLowerCase().includes(needle)
      );
    });
  }, [query, sessions, statusFilter]);
  const statusOptions = useMemo(() => ["all", ...new Set(sessions.map((session) => sessionStatus(session)))], [sessions]);
  const reachability = workspace?.worker?.reachability ?? "offline";
  const creating = !projectId;
  const editingScope = !!project && scopeView;
  const modelOptions = (catalogue?.models.filter((item) => item.included !== false).map((item) => item.id) ?? ["grok-4.7", "grok-4.6", "composer-2.5"]).filter(
    (id) => id !== "fixture",
  );
  const modeOptions = (catalogue?.modes.map((item) => item.id) ?? ["agent", "plan"]).filter((id) => id !== "fixture");

  const editor = (
    <section className="project-editor">
      <header className="workspace-hero">
        <div>
          <h1>{creating ? "Create project" : "Project scope"}</h1>
          <p className="workspace-subtitle">
            {creating ? "Choose the local folders available to every new session." : "Update repository access for future sessions."}
          </p>
        </div>
        <div className="row">
          {creating ? (
            <Link to="/workspace" className="btn-secondary">
              Cancel
            </Link>
          ) : (
            <Link to={`/project/${project?.id}`} className="btn-secondary">
              Back to project
            </Link>
          )}
          <button type="button" className="btn-primary" onClick={() => void save()}>
            {creating ? "Create project" : "Save changes"}
          </button>
        </div>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <div className="project-create-grid">
        <div className="card project-fields">
          <label>
            Project name
            <input value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <label>
            Description
            <textarea value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
        </div>
        <aside className="card project-workspace">
          <h2>Project workspace</h2>
          {selectedRoots.length === 0 ? <p>No folders selected yet.</p> : null}
          <ul className="root-summary">
            {selectedRoots.map((folder) => (
              <li key={folder.id}>
                <FolderGit2 aria-hidden="true" />
                <span>
                  <strong>{folderName(folder.relativePath)}</strong>
                  <span>
                    {folder.id === primaryId ? "Primary · " : ""}
                    {accessLabel(selected[folder.id], true)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <p className="scope-note">New sessions have a fresh context and only the selected folders.</p>
        </aside>
      </div>
      <section className="workspace-section">
        <h2>Repository access</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Folder</th>
                <th>Access</th>
                <th>Primary</th>
              </tr>
            </thead>
            <tbody>
              {browserFolders.map((folder) => {
                const included = !!selected[folder.id];
                const unavailable = folder.status !== "available";
                return (
                  <tr key={folder.id}>
                    <td>
                      <label className="folder-check">
                        <input
                          type="checkbox"
                          checked={included}
                          disabled={unavailable && !included}
                          onChange={() => toggle(folder)}
                        />
                        <span>
                          <strong>{folderName(folder.relativePath)}</strong>
                          <span>{folder.relativePath}</span>
                        </span>
                      </label>
                      {unavailable ? <p>This folder is a broken scope. The nearest parent is not used as a fallback.</p> : null}
                    </td>
                    <td>
                      {included ? (
                        <select
                          value={folder.id === primaryId ? "read_write" : selected[folder.id]}
                          disabled={folder.id === primaryId}
                          onChange={(event) =>
                            setSelected((current) => ({ ...current, [folder.id]: event.target.value as "read_write" | "read_only" }))
                          }
                        >
                          <option value="read_write">Read / write</option>
                          <option value="read_only">Read only</option>
                        </select>
                      ) : (
                        "Not included"
                      )}
                    </td>
                    <td>
                      <input
                        type="radio"
                        name="primary-root"
                        checked={primaryId === folder.id}
                        disabled={unavailable}
                        onChange={() => choosePrimary(folder)}
                        aria-label={`Primary ${folder.relativePath}`}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <details className="more-panel card">
        <summary>More project settings</summary>
        <div className="stack">
          {cachedAt ? <p>Cached inventory timestamp: {cachedAt}</p> : null}
          <p>
            Worker status: <strong>{reachability}</strong>
            {reachability !== "online" ? ". Cached folders can still create a project. Unavailable roots cannot start a session." : "."}
          </p>
          {project?.brokenRoots ? <p>This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
          <label>
            Instruction
            <textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} />
          </label>
          <label>
            Default model
            <select value={model} onChange={(event) => setModel(event.target.value)}>
              <option value="">No project default</option>
              {modelOptions.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
              {model && model !== "fixture" && !modelOptions.includes(model) ? <option value={model}>{model}</option> : null}
            </select>
          </label>
          <label>
            Default mode
            <select value={mode} onChange={(event) => setMode(event.target.value)}>
              <option value="">No project default</option>
              {modeOptions.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
              {mode && mode !== "fixture" && !modeOptions.includes(mode) ? <option value={mode}>{mode}</option> : null}
            </select>
          </label>
          <label>
            Concurrency
            <input value={concurrency} onChange={(event) => setConcurrency(event.target.value)} inputMode="numeric" />
          </label>
          <label>
            Sort order
            <input value={sortOrder} onChange={(event) => setSortOrder(event.target.value)} inputMode="numeric" />
          </label>
          <label>
            Primary folder
            <select value={primaryId} onChange={(event) => setPrimaryId(event.target.value)}>
              <option value="">Select a primary root</option>
              {selectedIds.map((id) => {
                const folder = browserFolders.find((item) => item.id === id);
                return (
                  <option key={id} value={id} disabled={folder?.status !== "available"}>
                    {folder?.relativePath ?? id}
                  </option>
                );
              })}
            </select>
          </label>
          {project ? (
            <button type="button" onClick={() => void setArchived(project.archivedAt === null)}>
              {project.archivedAt ? "Restore project" : "Archive project"}
            </button>
          ) : null}
          {editingScope ? (
            <p>Future sessions use the new scope. Existing session snapshots stay frozen until an explicit idle rebind.</p>
          ) : null}
        </div>
      </details>
    </section>
  );

  if (creating || editingScope) return editor;

  if (!project) {
    return (
      <section aria-busy={!error} aria-live="polite">
        <h1>Project</h1>
        {error ? (
          <div className="banner banner-error" role="alert">
            <p>{error}</p>
          </div>
        ) : (
          <p>Loading project…</p>
        )}
      </section>
    );
  }

  return (
    <section className="project-page">
      <header className="workspace-hero">
        <div>
          <h1>{project.name}</h1>
          <p className="workspace-subtitle">{project.description || "No description yet."}</p>
        </div>
        <div className="row">
          <Link to={`/project/${project.id}?view=scope`} className="btn-secondary">
            <Settings2 aria-hidden="true" />
            Edit scope
          </Link>
          {canStartSession ? (
            <Link to={`/conversation?projectId=${project.id}`} className="btn-primary">
              <Plus aria-hidden="true" />
              New session
            </Link>
          ) : (
            <p>New session is disabled while a selected root is unavailable or the project is archived.</p>
          )}
        </div>
      </header>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {project.brokenRoots ? <p>This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
      {project.archivedAt ? <p>This project is archived. Restore it from Edit scope before starting a new session.</p> : null}
      <ul className="root-chips">
        {(project.roots ?? []).map((root) => (
          <li key={root.folderId} className="card root-chip">
            <FolderGit2 aria-hidden="true" />
            <span>
              <strong>{folderName(root.relativePath)}</strong>
              <span>
                {root.primary ? "Primary · " : ""}
                {accessLabel(root.access, true)}
              </span>
            </span>
          </li>
        ))}
      </ul>
      <div className="project-tabs" role="tablist" aria-label="Session archive">
        <button type="button" role="tab" aria-selected={archiveFilter !== "archived"} className={archiveFilter !== "archived" ? "active" : ""} onClick={() => setTab("active")}>
          Active sessions
        </button>
        <button type="button" role="tab" aria-selected={archiveFilter === "archived"} className={archiveFilter === "archived" ? "active" : ""} onClick={() => setTab("archived")}>
          Archived sessions
        </button>
      </div>
      <div className="session-toolbar">
        <label className="session-search">
          Search sessions
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search sessions" />
        </label>
        <label>
          Status
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {status === "all" ? "All statuses" : status}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Session</th>
              <th>Model</th>
              <th>Status</th>
              <th>Last activity</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {visibleSessions.map((session) => {
              const status = sessionStatus(session);
              return (
                <tr key={session.id}>
                  <td>
                    <Link to={`/conversation/${session.id}`}>{session.title}</Link>
                  </td>
                  <td>{session.currentModel ?? session.model ?? "—"}</td>
                  <td>
                    <span className={`pill ${statusClass(status)}`}>{status}</span>
                  </td>
                  <td>{formatRelative(session.lastActivityAt)}</td>
                  <td>
                    {session.archivedAt ? (
                      <button type="button" onClick={() => void setSessionArchived(session, false)}>
                        Restore
                      </button>
                    ) : (
                      <details className="row-menu">
                        <summary>Session actions</summary>
                        <div className="stack">
                          <Link to={`/conversation/${session.id}`}>Open session</Link>
                          <button type="button" onClick={() => void setSessionArchived(session, true)}>
                            Archive session
                          </button>
                        </div>
                      </details>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {visibleSessions.length === 0 ? <p>No sessions match this view.</p> : null}
      {sessionCursor ? (
        <button type="button" onClick={() => void loadMoreSessions()}>
          Load more sessions
        </button>
      ) : null}
      <details className="more-panel card">
        <summary>More project details</summary>
        <div className="stack">
          {cachedAt ? <p>Cached inventory timestamp: {cachedAt}</p> : null}
          <p>Updated: {project.updatedAt}</p>
          <p>
            Worker status: <strong>{reachability}</strong>
            {reachability !== "online" ? ". Cached folders can still create a project. Unavailable roots cannot start a session." : "."}
          </p>
          {unavailableSelected.length > 0 ? <p>Unavailable roots cannot start a new session.</p> : null}
          <label>
            Archive filter
            <select
              value={archiveFilter}
              onChange={(event) => {
                localStorage.setItem(ARCHIVE_KEY, event.target.value);
                setArchiveFilter(event.target.value);
              }}
            >
              <option value="active">Active</option>
              <option value="archived">Archived</option>
              <option value="all">All</option>
            </select>
          </label>
          <button type="button" onClick={() => void setArchived(project.archivedAt === null)}>
            {project.archivedAt ? "Restore project" : "Archive project"}
          </button>
        </div>
      </details>
    </section>
  );
}
