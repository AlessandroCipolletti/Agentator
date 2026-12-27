import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { FolderInventoryItem, ProjectRecord, SessionRecord, WorkspaceData } from "@agentator/contracts";
import { createProject, fetchChanges, fetchFolders, fetchProject, fetchSessionPage, fetchWorkspace, patchProject } from "../../api/client";

const ARCHIVE_KEY = "agentator.sessions.archive";

function readArchiveFilter(): string {
  return localStorage.getItem(ARCHIVE_KEY) ?? "active";
}

export function ProjectPage() {
  const { projectId } = useParams();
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
  const cursorRef = useRef(0);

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
  }, []);

  useEffect(() => {
    if (!projectId) return;
    void (async () => {
      const loaded = await fetchProject(projectId);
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
      const listed = await fetchSessionPage(`projectId=${projectId}&archive=${archiveFilter}&limit=20`);
      setSessions(listed.items);
      setSessionCursor(listed.nextCursor);
    })().catch(() => setError("Project could not be loaded."));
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
          setSessions(listed.items);
          setSessionCursor(listed.nextCursor);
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

  async function save() {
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
    setSessions((current) => [...current, ...listed.items]);
    setSessionCursor(listed.nextCursor);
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

  return (
    <section className="stack">
      <h1>{project ? project.name : "Project"}</h1>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {cachedAt ? <p>Cached inventory timestamp: {cachedAt}</p> : null}
      {project ? <p>Updated: {project.updatedAt}</p> : null}
      <p>
        Worker status: <strong>{workspace?.worker?.reachability ?? "offline"}</strong>
        {(workspace?.worker?.reachability ?? "offline") !== "online"
          ? ". Cached folders can still create a project. Unavailable roots cannot start a session."
          : "."}
      </p>
      {project?.brokenRoots ? <p>This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
      <label>
        Name
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Description
        <input value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      <label>
        Instruction
        <textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} />
      </label>
      <label>
        Default model
        <input value={model} onChange={(event) => setModel(event.target.value)} />
      </label>
      <label>
        Default mode
        <input value={mode} onChange={(event) => setMode(event.target.value)} />
      </label>
      <label>
        Concurrency
        <input value={concurrency} onChange={(event) => setConcurrency(event.target.value)} inputMode="numeric" />
      </label>
      <label>
        Sort order
        <input value={sortOrder} onChange={(event) => setSortOrder(event.target.value)} inputMode="numeric" />
      </label>
      <h2>Roots</h2>
      <ul className="device-list">
        {browserFolders.map((folder) => (
          <li key={folder.id}>
            <label>
              <input type="checkbox" checked={!!selected[folder.id]} onChange={() => toggle(folder)} /> {folder.relativePath}
            </label>
            <p>Status: {folder.status}</p>
            {folder.status !== "available" ? <p>This folder is a broken scope. The nearest parent is not used as a fallback.</p> : null}
            {selected[folder.id] ? (
              <label>
                Access
                <select
                  value={folder.id === primaryId ? "read_write" : selected[folder.id]}
                  disabled={folder.id === primaryId}
                  onChange={(event) =>
                    setSelected((current) => ({ ...current, [folder.id]: event.target.value as "read_write" | "read_only" }))
                  }
                >
                  <option value="read_write">read_write</option>
                  <option value="read_only">read_only</option>
                </select>
              </label>
            ) : null}
          </li>
        ))}
      </ul>
      <label>
        Primary folder
        <select value={primaryId} onChange={(event) => setPrimaryId(event.target.value)}>
          <option value="">Select a primary root</option>
          {selectedIds.map((id) => {
            const folder = browserFolders.find((item) => item.id === id);
            return (
              <option key={id} value={id}>
                {folder?.relativePath ?? id}
              </option>
            );
          })}
        </select>
      </label>
      <div className="row">
        <button type="button" onClick={() => void save()}>
          {project ? "Save project" : "Create project"}
        </button>
        {project ? (
          <button type="button" onClick={() => void setArchived(project.archivedAt === null)}>
            {project.archivedAt ? "Restore project" : "Archive project"}
          </button>
        ) : null}
      </div>
      {project && unavailableSelected.length > 0 ? <p>Unavailable roots cannot start a new session.</p> : null}
      {project ? (
        <section className="stack">
          <h2>Sessions</h2>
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
          {canStartSession ? (
            <Link to={`/conversation?projectId=${project.id}`}>New session</Link>
          ) : (
            <p>New session is disabled while a selected root is unavailable or the project is archived.</p>
          )}
          <ul className="device-list">
            {sessions.map((session) => (
              <li key={session.id}>
                <Link to={`/conversation/${session.id}`}>{session.title}</Link>
                <p>State: {session.state}</p>
                <p>Model: {session.model ?? "default"}</p>
                <p>Last activity: {session.lastActivityAt}</p>
                {session.archivedAt ? <p>Archived</p> : null}
              </li>
            ))}
          </ul>
          {sessionCursor ? (
            <button type="button" onClick={() => void loadMoreSessions()}>
              Load more sessions
            </button>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
