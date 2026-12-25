import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { ProjectRecord, SessionRecord, WorkspaceData } from "@agentator/contracts";
import { createSession, fetchConversation, fetchProject, fetchWorkspace, patchSession } from "../../api/client";

export function SessionPage() {
  const { sessionId } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [title, setTitle] = useState("");
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createProjectId = search.get("projectId");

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
    if (!sessionId) return;
    const load = () =>
      fetchConversation(sessionId)
        .then((loaded) => {
          setSession(loaded);
          setTitle((current) => (current === "" || current === loaded.title ? loaded.title : current));
          if (loaded.projectId) {
            return fetchProject(loaded.projectId).then(setProject);
          }
          setProject(null);
          return undefined;
        })
        .catch(() => setError("Session could not be loaded."));
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [sessionId]);

  useEffect(() => {
    if (sessionId || !createProjectId) {
      setProject(null);
      return;
    }
    void fetchProject(createProjectId)
      .then(setProject)
      .catch(() => setError("Project could not be loaded."));
  }, [sessionId, createProjectId]);

  async function create() {
    try {
      const created = await createSession(
        createProjectId ? { projectId: createProjectId, title: title || undefined } : { title: title || "Global session" },
      );
      navigate(`/conversation/${created.id}`);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Session could not be created (${reason}).` : "Session could not be created. Missing or moved roots fail closed.");
    }
  }

  async function save(extra: Record<string, unknown> = {}) {
    if (!session) return;
    try {
      const updated = await patchSession(session.id, { expectedRevision: session.revision, title, ...extra });
      setSession(updated);
      setTitle(updated.title);
      setError(null);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Session update was rejected (${reason}).` : "Session update was rejected.");
    }
  }

  const snapshot = session?.scopeSnapshot;
  const running = session ? session.state !== "idle" && session.state !== "ready" : false;
  const reachability = workspace?.worker?.reachability ?? "offline";
  const canRebind = !!session && !running && session.archivedAt === null && reachability === "online";
  const primaryRoot = snapshot?.roots.find((root) => root.folderId === snapshot.primaryRootId);
  const canCreate =
    !createProjectId || (!!project && project.archivedAt === null && !project.brokenRoots && (project.roots ?? []).every((root) => root.status === "available"));

  return (
    <section className="stack">
      <h1>{session ? session.title : createProjectId ? "New project session" : "New global session"}</h1>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <p>Transcripts arrive later. This screen stores the frozen scope and does not start an agent.</p>
      <p>
        Worker status: <strong>{reachability}</strong>
        {reachability !== "online" ? ". Rebind waits until the Mac is online. Session create still uses the last inventory." : "."}
      </p>
      {!session && createProjectId ? (
        <p>
          Project: {project ? <Link to={`/project/${project.id}`}>{project.name}</Link> : createProjectId}
        </p>
      ) : null}
      {!session && project?.brokenRoots ? <p>This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
      {!session && project?.archivedAt ? <p>Archived projects cannot start a new session.</p> : null}
      <label>
        Title
        <input value={title} onChange={(event) => setTitle(event.target.value)} />
      </label>
      {!session ? (
        <button type="button" disabled={!canCreate} onClick={() => void create()}>
          {createProjectId ? "Create project session" : "Create global session"}
        </button>
      ) : null}
      {session ? (
        <>
          <p>State: {session.state}</p>
          <p>
            Project: {session.projectId ? <Link to={`/project/${session.projectId}`}>{project?.name ?? session.projectId}</Link> : "global"}
          </p>
          <p>Model: {session.model ?? "default"}</p>
          <p>Mode: {session.mode ?? "default"}</p>
          <p>Created: {session.createdAt}</p>
          <p>Last activity: {session.lastActivityAt}</p>
          <p>Revision: {session.revision}</p>
          {session.archivedAt ? <p>Archived: {session.archivedAt}</p> : null}
          <p>Scope kind: {snapshot?.kind}</p>
          <p>Primary root: {primaryRoot ? `${primaryRoot.relativePath} (${snapshot?.primaryRootId})` : snapshot?.primaryRootId}</p>
          <p>Scope revision: {session.scopeRevision}</p>
          {snapshot?.instruction ? <p>Instruction: {snapshot.instruction}</p> : null}
          <ul className="device-list">
            {snapshot?.roots.map((root) => (
              <li key={`${root.folderId}:${root.relativePath}`}>
                <p>
                  {root.relativePath}: {root.access}
                </p>
                <p>Location: {root.folderId}:{root.relativePath}</p>
              </li>
            ))}
          </ul>
          <div className="row">
            <button type="button" onClick={() => void save()}>
              Rename
            </button>
            <button
              type="button"
              onClick={() => void save({ archived: session.archivedAt === null, confirmArchive: running ? confirmArchive : true })}
            >
              {session.archivedAt ? "Restore session" : "Archive session"}
            </button>
            <button type="button" disabled={!canRebind} onClick={() => void save({ rebind: true })}>
              Rebind idle scope
            </button>
          </div>
          <p>Rebind requires an idle session and an online worker. A fresh session is the alternative.</p>
          {running ? (
            <>
              <p>No unresolved approvals are stored yet. Approvals arrive with the interaction bridge.</p>
              <label>
                <input type="checkbox" checked={confirmArchive} onChange={(event) => setConfirmArchive(event.target.checked)} /> Confirm
                archive of a running session
              </label>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
