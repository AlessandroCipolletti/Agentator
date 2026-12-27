import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  decodeComposerSelection,
  encodeComposerSelection,
  type CapabilityCatalogue,
  type CredentialProfile,
  type InteractionRecord,
  type ProjectRecord,
  type SessionQueue,
  type SessionRecord,
  type TranscriptMessage,
  type WorkflowDefinition,
  type WorkflowInput,
  type WorkflowRunRecord,
  type WorkspaceData,
} from "@agentator/contracts";
import {
  cancelSession,
  createSession,
  fetchAllInteractions,
  fetchAllMessages,
  fetchCapabilities,
  fetchCredentials,
  fetchChanges,
  fetchConversation,
  fetchProject,
  fetchQueue,
  fetchWorkflowRun,
  fetchWorkflowVersion,
  fetchWorkflows,
  fetchWorkspace,
  patchSession,
  approveDirtyBaseline,
  pauseSession,
  recoverSession,
  resumeSession,
  rehydrateSession,
  sendMessage,
  answerWorkflowRun,
  cancelWorkflowRun,
  pauseWorkflowRun,
  resumeWorkflowRun,
  previewWorkflowRun,
  insertPausedWorkflowRun,
} from "../../api/client";
import { InteractionCards } from "../interactions";
import { ComposerAttach } from "./ComposerAttach";
import { defaultParamValues, encodeWorkflowInputs, programHasDeferredBlocks, publishedInputs, validateWorkflowParams } from "../workflows";

const DRAFT_PREFIX = "agentator.draft.";

function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

function readDraft(sessionId: string): string {
  try {
    return localStorage.getItem(draftKey(sessionId)) ?? "";
  } catch {
    return "";
  }
}

export function SessionPage() {
  const { sessionId } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [interactions, setInteractions] = useState<InteractionRecord[]>([]);
  const [project, setProject] = useState<ProjectRecord | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [queue, setQueue] = useState<SessionQueue | null>(null);
  const [runDetail, setRunDetail] = useState<WorkflowRunRecord | null>(null);
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState("");
  const [draftRevision, setDraftRevision] = useState(0);
  const [attachmentId, setAttachmentId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [modelId, setModelId] = useState("grok-4.7");
  const [mode, setMode] = useState("agent");
  const [modeChoice, setModeChoice] = useState("native:agent");
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [workflowsLoaded, setWorkflowsLoaded] = useState(false);
  const [workflowInputs, setWorkflowInputs] = useState<WorkflowInput[]>([]);
  const [workflowParams, setWorkflowParams] = useState<Record<string, string>>({});
  const [workflowDeferred, setWorkflowDeferred] = useState(false);
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [profiles, setProfiles] = useState<CredentialProfile[]>([]);
  const [profileAlias, setProfileAlias] = useState("cached-login");
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [sending, setSending] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [pendingClientId, setPendingClientId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyFallback, setCopyFallback] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const composerSessionRef = useRef<string | null>(null);
  const chooseSeqRef = useRef(0);
  const loadedTitleRef = useRef("");
  const [sequencePage, setSequencePage] = useState(0);
  const [queuePage, setQueuePage] = useState(0);
  const [planPreview, setPlanPreview] = useState<{
    path: string;
    size?: number;
    hash?: string;
    rootId?: string;
    content?: string;
    truncated?: boolean;
    error?: string;
    loading?: boolean;
  } | null>(null);
  const [insertDraft, setInsertDraft] = useState("");
  const sequencePageSize = 20;
  const stickToBottomRef = useRef(true);
  const scrollYRef = useRef(0);

  const createProjectId = search.get("projectId");

  async function loadSession(id: string) {
    const loaded = await fetchConversation(id);
    setSession(loaded);
    setTitle((current) => (current === "" || current === loadedTitleRef.current ? loaded.title : current));
    loadedTitleRef.current = loaded.title;
    if (composerSessionRef.current !== loaded.id) {
      composerSessionRef.current = loaded.id;
      const nextMode = loaded.mode === "plan" ? "plan" : "agent";
      setMode(nextMode);
      setModeChoice(`native:${nextMode}`);
      setWorkflowInputs([]);
      setWorkflowParams({});
      setModelId(loaded.model && loaded.model !== "" ? loaded.model : "grok-4.7");
    }
    if (loaded.projectId) {
      setProject(await fetchProject(loaded.projectId));
    } else {
      setProject(null);
    }
    setMessages(await fetchAllMessages(id));
    setQueue(await fetchQueue(id));
    setInteractions(await fetchAllInteractions(id));
    if (loaded.workflowRun?.id) {
      setRunDetail(await fetchWorkflowRun(loaded.workflowRun.id));
    } else {
      setRunDetail(null);
    }
  }

  function requestError(caught: unknown, fallback: string): string {
    const reason = (caught as Error & { reason?: string }).reason;
    const message = caught instanceof Error ? caught.message : "";
    if (reason) return `${fallback} (${reason}).`;
    if (message && message !== "Response data was invalid") return `${fallback}: ${message}`;
    return fallback;
  }

  async function openPlanPreview(next: { path: string; size?: number; hash?: string; rootId?: string }) {
    setPlanPreview({ ...next, loading: true });
    if (!session?.workflowRun?.id) {
      setPlanPreview({ ...next, error: "No associated workflow run", loading: false });
      return;
    }
    try {
      const current = await fetchWorkflowRun(session.workflowRun.id);
      let run = await previewWorkflowRun(session.workflowRun.id, {
        expectedRevision: current.revision,
        relativePath: next.path,
        contentHash: next.hash,
        rootId: next.rootId,
      });
      for (let attempt = 0; attempt < 20 && run.previewPending && !run.lastPreview?.preview; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        run = await fetchWorkflowRun(session.workflowRun.id);
      }
      if (run.lastPreview?.relativePath === next.path && typeof run.lastPreview.preview === "string") {
        setPlanPreview({
          ...next,
          content: run.lastPreview.preview,
          truncated: run.lastPreview.previewTruncated,
          size: run.lastPreview.size,
          hash: run.lastPreview.contentHash,
          loading: false,
        });
        setRunDetail(run);
        return;
      }
      setPlanPreview({
        ...next,
        error: run.previewError ?? "Preview is not ready",
        loading: false,
      });
    } catch (caught) {
      setPlanPreview({ ...next, error: requestError(caught, "Plan preview was rejected"), loading: false });
    }
  }

  useEffect(() => {
    const loadWorkspace = () => {
      void fetchWorkspace()
        .then(setWorkspace)
        .catch(() => undefined);
      void fetchCapabilities()
        .then((next) => {
          setCatalogue(next);
        })
        .catch(() => undefined);
      void fetchCredentials()
        .then((next) => {
          setProfiles(next.items.filter((item) => item.enabled));
          if (next.items.some((item) => item.alias === "cached-login" && item.enabled)) {
            setProfileAlias((current) => current || "cached-login");
          }
        })
        .catch(() => undefined);
      void fetchWorkflows("enabled=1&archive=active")
        .then((items) => {
          setWorkflows(items.filter((item) => item.enabled && !item.archived && item.currentVersion > 0));
          setWorkflowsLoaded(true);
        })
        .catch(() => undefined);
    };
    void loadWorkspace();
    const workflowCursor = { current: 0 };
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadWorkspace();
      void fetchChanges(workflowCursor.current)
        .then((changes) => {
          workflowCursor.current = changes.nextCursor;
          if (changes.items.some((item) => item.entityType === "workflow") || changes.resyncRequired) return loadWorkspace();
          return undefined;
        })
        .catch(() => loadWorkspace());
    }, 2500);
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadWorkspace();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    setDraft(readDraft(sessionId));
    const load = () =>
      loadSession(sessionId).catch(() => setError("Session could not be loaded."));
    void load();
    const active =
      !session ||
      session.state === "queued" ||
      session.state === "running" ||
      session.state === "paused" ||
      session.state === "awaiting_answer" ||
      session.state === "awaiting_permission" ||
      session.state === "awaiting_plan_review";
    const interval = active ? 2500 : 8000;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchChanges(cursorRef.current)
        .then((changes) => {
          cursorRef.current = changes.nextCursor;
          if (changes.resyncRequired) {
            cursorRef.current = changes.nextCursor;
          }
          return load();
        })
        .catch(() => load());
    }, interval);
    const catchUp = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("focus", catchUp);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("focus", catchUp);
    };
  }, [sessionId, session?.state]);

  useEffect(() => {
    const onScroll = () => {
      const doc = document.documentElement;
      stickToBottomRef.current = doc.scrollHeight - window.scrollY - window.innerHeight < 96;
      scrollYRef.current = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    if (stickToBottomRef.current) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      scrollYRef.current = window.scrollY;
      return;
    }
    window.scrollTo(0, scrollYRef.current);
  }, [messages, queue, runDetail, interactions]);

  useEffect(() => {
    if (sessionId || !createProjectId) {
      setProject(null);
      return;
    }
    void fetchProject(createProjectId)
      .then(setProject)
      .catch(() => setError("Project could not be loaded."));
  }, [sessionId, createProjectId]);

  const snapshot = session?.scopeSnapshot;
  const running = session ? !["idle", "ready"].includes(session.state) : false;
  const canChangeProfile = !!session && (["idle", "ready"].includes(session.state) || (session.state === "quota_blocked" && !session.rehydrationRequired));
  const reachability = workspace?.worker?.reachability ?? "offline";
  const canRebind = !!session && !running && session.archivedAt === null && reachability === "online";
  const primaryRoot = snapshot?.roots.find((root) => root.folderId === snapshot.primaryRootId);
  const canCreate =
    !createProjectId || (!!project && project.archivedAt === null && !project.brokenRoots && (project.roots ?? []).every((root) => root.status === "available"));
  const waiting =
    session?.state === "awaiting_answer" ||
    session?.state === "awaiting_permission" ||
    session?.state === "awaiting_plan_review";
  const showRunning = reachability === "online" && session?.state === "running";
  const showQueued = session?.state === "queued";
  const showWaiting = reachability === "online" && waiting;

  const lifecycle = useMemo(() => {
    if (!session) return null;
    return {
      completed: session.completedCount ?? 0,
      queued: session.queuedCount ?? 0,
      promptCount: session.promptCountKnown === false ? "unknown" : String(session.promptCount ?? 0),
    };
  }, [session]);

  async function create() {
    try {
      const created = await createSession(
        createProjectId
          ? { projectId: createProjectId, title: title || undefined, profileAlias }
          : { title: title || "Global session", profileAlias },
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

  async function recover(action: string) {
    if (!session) return;
    try {
      const updated = await recoverSession(session.id, action, session.revision);
      setSession(updated);
      setError(null);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Recovery was rejected (${reason}).` : "Recovery was rejected.");
    }
  }

  const selected = decodeComposerSelection(modeChoice);
  const workflowSelected = selected?.kind === "workflow";
  const paramIssues = workflowSelected ? validateWorkflowParams(workflowInputs, workflowParams) : [];

  useEffect(() => {
    if (selected?.kind !== "workflow" || !workflowsLoaded) return;
    const current = workflows.find((item) => item.id === selected.definitionId);
    if (!current) {
      setModeChoice("native:agent");
      setMode("agent");
      setWorkflowInputs([]);
      setWorkflowParams({});
      setWorkflowDeferred(false);
      setError("The selected workflow is no longer available in the composer.");
      return;
    }
    if (current.currentVersion !== selected.version) {
      void chooseMode(encodeComposerSelection({ kind: "workflow", definitionId: current.id, version: current.currentVersion }));
    }
  }, [workflows, workflowsLoaded, selected?.kind, selected?.kind === "workflow" ? selected.definitionId : "", selected?.kind === "workflow" ? selected.version : 0]);

  async function chooseMode(value: string) {
    const seq = ++chooseSeqRef.current;
    setModeChoice(value);
    const next = decodeComposerSelection(value);
    if (!next || next.kind === "native") {
      setMode(next?.kind === "native" ? next.mode : "agent");
      setWorkflowInputs([]);
      setWorkflowParams({});
      setWorkflowDeferred(false);
      return;
    }
    try {
      const published = await fetchWorkflowVersion(next.definitionId, next.version);
      if (seq !== chooseSeqRef.current) return;
      const inputs = publishedInputs(published.program);
      setWorkflowInputs(inputs);
      setWorkflowParams(defaultParamValues(inputs));
      setWorkflowDeferred(programHasDeferredBlocks(published.program));
      setError(null);
    } catch {
      if (seq !== chooseSeqRef.current) return;
      setWorkflowInputs([]);
      setWorkflowParams({});
      setWorkflowDeferred(true);
      setError("The selected workflow version could not be loaded.");
    }
  }

  async function send(nextModel = modelId, nextMode = mode) {
    if (!session || sending || draft.trim() === "") return;
    if (workflowSelected) {
      await startWorkflow();
      return;
    }
    if (session.state === "awaiting_plan_review" && nextMode === "agent") {
      setError("Plan Mode stays until the native plan review is answered (plan_review_pending).");
      return;
    }
    if (catalogue && (!catalogue.models.some((item) => item.id === nextModel) || !catalogue.modes.some((item) => item.id === nextMode))) {
      setError("The selected model or mode is not available (unsupported_capability).");
      return;
    }
    const key = pendingKey ?? crypto.randomUUID();
    const clientMessageId = pendingClientId ?? crypto.randomUUID();
    setPendingKey(key);
    setPendingClientId(clientMessageId);
    setSending(true);
    const payload = {
      text: draft,
      selection: { kind: "native", mode: nextMode },
      model: { id: nextModel, speed: "standard" },
      catalogueRevision: catalogue?.revision,
      attachmentIds: attachmentId ? [attachmentId] : [],
      clientMessageId,
    };
    try {
      const fresh = await fetchConversation(session.id);
      await sendMessage(session.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
      setDraft("");
      setAttachmentId(null);
      localStorage.removeItem(draftKey(session.id));
      setPendingKey(null);
      setPendingClientId(null);
      await loadSession(session.id);
      setError(null);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      try {
        const fresh = await fetchConversation(session.id);
        setSession(fresh);
        if (status === 409) {
          await sendMessage(session.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
          setDraft("");
          setAttachmentId(null);
          localStorage.removeItem(draftKey(session.id));
          setPendingKey(null);
          setPendingClientId(null);
          await loadSession(session.id);
          setError(null);
          return;
        }
      } catch {
        // keep the original failure and the same idempotency key
      }
      const reason = (caught as Error & { reason?: string }).reason;
      setError(
        reason === "unsupported_capability" || reason === "stale_catalogue"
          ? `The selected model or mode is not available (${reason}).`
          : requestError(caught, "Send failed. Retry uses the same idempotency key"),
      );
    } finally {
      setSending(false);
    }
  }

  async function startWorkflow() {
    if (!session || sending || draft.trim() === "" || selected?.kind !== "workflow") return;
    if (workflowDeferred) {
      setError("This workflow contains blocks whose runtime is not available yet.");
      return;
    }
    if (paramIssues.length > 0) {
      setError(paramIssues[0]?.message ?? "Workflow inputs are invalid.");
      return;
    }
    const key = pendingKey ?? crypto.randomUUID();
    const clientMessageId = pendingClientId ?? crypto.randomUUID();
    setPendingKey(key);
    setPendingClientId(clientMessageId);
    setSending(true);
    const payload = {
      text: draft,
      selection: {
        kind: "workflow",
        definitionId: selected.definitionId,
        version: selected.version,
        inputs: encodeWorkflowInputs(workflowInputs, workflowParams),
      },
      model: { id: modelId, speed: "standard" },
      catalogueRevision: catalogue?.revision,
      attachmentIds: attachmentId ? [attachmentId] : [],
      clientMessageId,
    };
    try {
      const fresh = await fetchConversation(session.id);
      await sendMessage(session.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
      setDraft("");
      setAttachmentId(null);
      localStorage.removeItem(draftKey(session.id));
      setPendingKey(null);
      setPendingClientId(null);
      await loadSession(session.id);
      setError(null);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Workflow start was rejected (${reason}).` : requestError(caught, "Workflow start failed. Retry uses the same idempotency key"));
    } finally {
      setSending(false);
    }
  }

  async function mutateControl(
    action: "pause" | "resume" | "cancel" | "cancel-unsent",
    turnId?: string,
  ) {
    if (!session) return;
    try {
      const fresh = await fetchConversation(session.id);
      if (action === "pause") {
        await pauseSession(fresh.id, fresh.revision);
      } else if (action === "resume") {
        await resumeSession(fresh.id, fresh.revision);
      } else if (action === "cancel-unsent") {
        await cancelSession(fresh.id, {
          expectedSessionRevision: fresh.revision,
          cancelUnsent: true,
          cancelActive: false,
          turnIds: turnId ? [turnId] : [],
        });
      } else {
        await cancelSession(fresh.id, {
          expectedSessionRevision: fresh.revision,
          cancelUnsent: true,
          cancelActive: true,
        });
      }
      await loadSession(session.id);
      setError(null);
    } catch (caught) {
      setError(requestError(caught, "The queue control request failed. Reload and retry"));
      await loadSession(session.id).catch(() => undefined);
    }
  }

  async function copyText(label: string, value: string) {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard");
      }
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setCopyFallback(null);
      setError(null);
      return;
    } catch {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "true");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      const copiedOk = document.execCommand("copy");
      document.body.removeChild(area);
      if (copiedOk) {
        setCopied(label);
        setCopyFallback(null);
        setError(null);
        return;
      }
      setCopyFallback(value);
      setError("Clipboard is unavailable. The text is selected below so you can copy it.");
    }
  }

  return (
    <section className="stack">
      <h1>{session ? session.title : createProjectId ? "New project session" : "New global session"}</h1>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <p>
        Worker status: <strong>{reachability}</strong>
        {reachability !== "online"
          ? `. Last heartbeat is shown. Queue length is ${session?.queuedCount ?? 0}. Work is not claimed as started while the Mac is offline.`
          : "."}
      </p>
      {workspace?.worker?.lastHeartbeatAt ? <p>Last heartbeat: {workspace.worker.lastHeartbeatAt}</p> : <p>Last heartbeat: never</p>}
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
        <label>
          Credential profile
          <select value={profileAlias} onChange={(event) => setProfileAlias(event.target.value)}>
            {(profiles.length > 0 ? profiles : [{ alias: "cached-login", maskedIdentifier: "cached Grok login" }]).map((profile) => (
              <option key={profile.alias} value={profile.alias}>
                {profile.alias} · {profile.maskedIdentifier}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {!session ? (
        <button type="button" disabled={!canCreate} onClick={() => void create()}>
          {createProjectId ? "Create project session" : "Create global session"}
        </button>
      ) : null}
      {session ? (
        <>
          <div className="lifecycle">
            <p>State: {session.state}</p>
            <p>Worker: {reachability}</p>
            <p>
              Project: {session.projectId ? <Link to={`/project/${session.projectId}`}>{project?.name ?? session.projectId}</Link> : "global"}
            </p>
            <p>Created: {session.createdAt}</p>
            <p>Last activity: {session.lastActivityAt}</p>
            <p>Active model: {session.currentModel ?? session.model ?? "grok-4.7"}</p>
            <p>Current mode: {session.mode === "plan" ? "plan" : "agent"}</p>
            <p>Credential profile: {session.profileAlias ?? "cached-login"}</p>
            {canChangeProfile ? (
              <label>
                Change profile at this safe boundary
                <select
                  value={session.profileAlias ?? "cached-login"}
                  onChange={(event) => void save({ profileAlias: event.target.value })}
                >
                  {(profiles.length > 0 ? profiles : [{ alias: session.profileAlias ?? "cached-login", maskedIdentifier: "registered" }]).map((profile) => (
                    <option key={profile.alias} value={profile.alias}>
                      {profile.alias}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <p>
              Completed / queued: {lifecycle?.completed ?? 0} / {lifecycle?.queued ?? 0}
            </p>
            <p>Prompt count: {session.promptCountKnown === false ? "unknown" : (lifecycle?.promptCount ?? "unknown")}</p>
            {session.workflowCompleted ? <p>Completed workflow</p> : null}
            <p>Current prompt: {session.currentPromptTitle ?? "none"}</p>
            <p>Current phase: {session.currentPhase ?? session.state}</p>
            <p>Elapsed: {session.elapsedMs == null ? "n/a" : `${session.elapsedMs} ms`}</p>
            <p>Blocked reason: {session.blockedReason ?? (reachability !== "online" ? "worker offline" : "none")}</p>
            {session.gitSummary?.repos?.length ? (
              <div className="git-summary">
                <p>Git receipts</p>
                <ul className="device-list">
                  {session.gitSummary.repos.map((repo) => (
                    <li key={`${repo.identity}:${repo.resultingHead}`}>
                      <p>
                        {repo.branch || "unknown branch"} · {repo.outcome} · {repo.success ? "success" : "failed"}
                        {repo.pushed ? " · pushed" : ""}
                      </p>
                      <p>
                        Baseline {repo.baselineHead || "none"} → {repo.resultingHead || "none"}
                        {repo.remote ? ` · remote ${repo.remote}` : ""}
                      </p>
                      {repo.sessionId || repo.turnId || repo.commandId ? (
                        <p>
                          Session {repo.sessionId || "none"} · turn {repo.turnId || "none"} · command {repo.commandId || "none"}
                        </p>
                      ) : null}
                      {repo.error ? <p>Git error: {repo.error}</p> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {session.recovery ? (
              <div className="recovery-banner">
                <p>
                  Recovery needed: {session.recovery.classification}. The native or Git outcome is not safe to retry automatically.
                  Exactly-once external side effects are not guaranteed.
                </p>
                {session.recovery.contextLoss ? (
                  <p>A fresh native session would lose hidden context and cached tokens. The restored conversation is not identical.</p>
                ) : null}
                {session.recovery.handoff ? (
                  <p>Fresh-session handoff was recorded. Send a new prompt only after reviewing the lost native context.</p>
                ) : null}
                <div className="row">
                  {session.recovery.actions.includes("retry") ? (
                    <button type="button" onClick={() => void recover("retry")}>
                      Retry verified never started
                    </button>
                  ) : null}
                  {session.recovery.actions.includes("reconcile") ? (
                    <button type="button" onClick={() => void recover("reconcile")}>
                      Reconcile
                    </button>
                  ) : null}
                  {session.recovery.actions.includes("cancel") ? (
                    <button type="button" onClick={() => void recover("cancel")}>
                      Cancel recovery
                    </button>
                  ) : null}
                  {session.recovery.actions.includes("skip") ? (
                    <button type="button" onClick={() => void recover("skip")}>
                      Skip with audit
                    </button>
                  ) : null}
                  {session.recovery.actions.includes("handoff") ? (
                    <button type="button" onClick={() => void recover("handoff")}>
                      Fresh-session handoff
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {session.blockedReason === "dirty_baseline" ? (
              <p>Unrelated dirty files are present. Approve a safe separation strategy before mutating work continues. Existing changes are never stashed, reset, or cleaned automatically.</p>
            ) : null}
            {session.blockedReason === "partial_git_failure" ? (
              <p>One repository succeeded and another failed. Successful commits were kept. The session is paused for reconcile.</p>
            ) : null}
            {session.blockedReason === "missing_receipt" ? (
              <p>A required Git receipt is missing. The session stays blocked until the repository state is reconciled.</p>
            ) : null}
            {session.blockedReason === "repository_lock" ? (
              <p>Another session holds a writable repository lock. This turn waits until that lock is released.</p>
            ) : null}
            {session.blockedReason === "wrong_remote" || session.blockedReason === "wrong_branch" ? (
              <p>Push was refused because the remote or branch did not match the approved target.</p>
            ) : null}
            {session.blockedReason === "push_unreconciled" || session.blockedReason === "push_failed" ? (
              <p>The remote ref did not match the approved local SHA. The session is paused. There is no blind retry and no force push.</p>
            ) : null}
            {session.blockedReason === "default_branch_protected" ? (
              <p>The default branch is protected. Push stays blocked unless owner policy explicitly allows it.</p>
            ) : null}
            {session.blockedReason === "read_only_git_mutation" ? (
              <p>A read-only repository changed during the turn. Writes and Git mutations in read-only roots are denied.</p>
            ) : null}
            {session.blockedReason === "unrelated_dirty_staged" || session.blockedReason === "private_file_staged" ? (
              <p>The commit included unrelated dirty files or private worker state. Those files were not accepted.</p>
            ) : null}
            {session.blockedReason === "destructive_git_denied" ? (
              <p>A destructive Git command was denied. Force push, reset, clean, stash, pull, rebase, and worktree changes stay blocked.</p>
            ) : null}
            {showRunning ? <p>Turn in progress.</p> : null}
            {showWaiting ? (
              <p>
                {`Waiting for an owner ${
                  session.state === "awaiting_permission"
                    ? "permission decision"
                    : session.state === "awaiting_plan_review"
                      ? "plan review"
                      : "answer"
                }. The native turn is still held.`}
              </p>
            ) : null}
            {waiting && reachability !== "online" ? (
              <p>The request remains pending. There is no running animation while the worker is offline.</p>
            ) : null}
            {session.state === "quota_blocked" ? (
              <p>
                Quota is blocked. Queued jobs are retained.
                {session.quotaResetAt ? ` Confirmed retry/reset: ${session.quotaResetAt}.` : " No confirmed retry/reset time is recorded."}
              </p>
            ) : null}
            {session.rehydrationRequired ? (
              <div>
                <p>
                  Failover requires explicit rehydration onto {session.failoverAlias ?? "another authorized profile"}.
                  The previous native session is not assumed to be accessible. Context and cache are lost.
                  Queued jobs and the visible transcript are retained. Stale approvals are not replayed.
                  The replacement is reseeded with a bounded summary, plan refs, last completed turn, and the current queue.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    if (!session.failoverAlias) return;
                    void rehydrateSession(session.id, session.revision, session.failoverAlias)
                      .then((updated) => setSession(updated))
                      .catch(() => setError("Rehydration was rejected."));
                  }}
                >
                  Rehydrate explicitly
                </button>
              </div>
            ) : null}
            {session.state === "offline" || session.blockedReason === "worker_offline" ? (
              <p>The worker is offline. Queued jobs are retained. This is not a user pause or a quota pause.</p>
            ) : null}
            {session.state === "paused" ? (
              <p>The session is paused by the owner. Resume continues the retained queue.</p>
            ) : null}
            {session.state === "recovering" || session.blockedReason === "needs_recovery" ? (
              <p>The native request is stale or needs recovery. A later answer cannot approve the lost runtime request. Re-elicitation requires an explicit recovery action.</p>
            ) : null}
            {session.blockedReason === "severe_error" || session.workflowRun?.cursor?.reason === "severe_error" ? (
              <p>A severe error paused the remaining workflow. Resume retries only a verified never-started dispatch. Skip with audit does not count as success. Cancel stops the run.</p>
            ) : null}
            {session.state === "awaiting_plan_review" ? (
              <p>Plan Mode stays active until this native review is answered. An Agent-mode follow-up is not sent while the review is pending.</p>
            ) : null}
            {session.nativeSessionRef ? <p>Native session: {session.nativeSessionRef}</p> : null}
            {showQueued ? <p>Work is queued. It has not started.</p> : null}
            {session.archivedAt ? <p>Archived: {session.archivedAt}</p> : null}
          </div>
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
            <label>
              <input type="checkbox" checked={confirmArchive} onChange={(event) => setConfirmArchive(event.target.checked)} /> Confirm
              archive of a running session
            </label>
          ) : null}

          <InteractionCards
            interactions={interactions}
            workerOnline={reachability === "online"}
            focusId={search.get("interaction")}
            onChanged={async () => {
              if (sessionId) await loadSession(sessionId);
            }}
          />

          {session.workflowRun ? (
            <section className="stack" id="workflow-run">
              <h2>Workflow run</h2>
              <p>
                <Link to={`/workflows/${session.workflowRun.definitionId}`}>Open workflow definition</Link>
                {" · "}
                <a href="#workflow-run">Associated run {session.workflowRun.id}</a>
              </p>
              <p>
                Status {session.workflowRun.status}. Pinned version {session.workflowRun.version}. Cursor index{" "}
                {String(session.workflowRun.cursor.index ?? 0)}.
              </p>
              {session.workflowRun.status === "paused_quota" ? (
                <p>
                  Workflow is paused for quota. Queued jobs are retained.
                  {session.rehydrationRequired
                    ? " Explicit rehydration is required before this run can continue on another authorized profile."
                    : " Resume waits for a confirmed reset or an owner action."}
                </p>
              ) : null}
              {runDetail?.progress ? (
                <>
                  <p>Current block: {runDetail.progress.currentBlockLabel ?? runDetail.progress.currentBlockId ?? "none"}</p>
                  <p>
                    Completed prompts: {runDetail.progress.completedPromptCount}. Waiting prompts: {runDetail.progress.waitingPromptCount}.
                    Known prompt total: {runDetail.progress.promptCountKnown ? String(runDetail.progress.knownPromptCount ?? 0) : "unknown"}.
                  </p>
                  <p>
                    Succeeded turns: {runDetail.progress.succeededTurns}. Approval answers are not counted as workflow turns.
                  </p>
                  <p>
                    Current mode: {runDetail.progress.currentMode}. Current model: {runDetail.progress.currentModel || "unknown"}.
                  </p>
                  <p>Iteration: {runDetail.progress.iterationKnown ? runDetail.progress.iteration : "unknown"}</p>
                  <p>Progress percentage: unknown totals stay unlabeled. No invented percentage is shown.</p>
                  <p>Last activity: {runDetail.progress.lastActivityAt}</p>
                  <p>Elapsed: {runDetail.progress.elapsedMs == null ? "n/a" : `${runDetail.progress.elapsedMs} ms`}</p>
                  <p>Blocked reason: {runDetail.progress.blockedReason ?? "none"}</p>
                  {runDetail.progress.error ? <p>Error: {runDetail.progress.error}</p> : null}
                  {runDetail.progress.futureKnownPrompts.length > 0 ? (
                    <>
                      <p>Future known prompts</p>
                      <ol>
                        {runDetail.progress.futureKnownPrompts.map((item) => (
                          <li key={String(item.blockId)}>
                            {String(item.label ?? item.blockId)} · {String(item.status ?? "pending")}
                          </li>
                        ))}
                      </ol>
                    </>
                  ) : (
                    <p>No later known prompts remain.</p>
                  )}
                  {runDetail.progress.dynamicPlaceholders.length > 0 ? (
                    <p>Later dynamic work is unknown until those blocks run.</p>
                  ) : null}
                  {runDetail.progress.queuedManualFollowUp.length > 0 ? (
                    <>
                      <p>Queued manual follow-up after the reserved workflow segment</p>
                      <ul>
                        {runDetail.progress.queuedManualFollowUp.map((item) => (
                          <li key={String(item.turnId)}>
                            #{String(item.sequence)} {String(item.prompt)}
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p>No queued manual follow-up.</p>
                  )}
                  <p>Serial sequence</p>
                  <ol>
                    {runDetail.progress.sequence.slice(sequencePage * sequencePageSize, (sequencePage + 1) * sequencePageSize).map((item, itemIndex) => (
                      <li key={`${String(item.frame ?? "")}:${String(item.blockId)}:${itemIndex}`}>
                        {String(item.type)} · {String(item.label ?? item.blockId)} · {String(item.status)}
                        {item.reason ? ` · ${String(item.reason)}` : ""}
                        {item.iteration ? ` · iteration ${String(item.iteration)}` : ""}
                      </li>
                    ))}
                  </ol>
                  {runDetail.progress.sequence.length > sequencePageSize ? (
                    <div className="row">
                      <button type="button" disabled={sequencePage === 0} onClick={() => setSequencePage((page) => Math.max(0, page - 1))}>
                        Previous sequence page
                      </button>
                      <p>
                        Sequence page {sequencePage + 1} of {Math.ceil(runDetail.progress.sequence.length / sequencePageSize)}
                      </p>
                      <button
                        type="button"
                        disabled={(sequencePage + 1) * sequencePageSize >= runDetail.progress.sequence.length}
                        onClick={() => setSequencePage((page) => page + 1)}
                      >
                        Next sequence page
                      </button>
                    </div>
                  ) : null}
                  {(runDetail.blockRuns ?? [])
                    .filter((item) => Array.isArray(item.refs) || (item.output && typeof item.output === "object" && Array.isArray((item.output as { files?: unknown }).files)))
                    .map((item) => {
                      const files = Array.isArray(item.refs)
                        ? item.refs
                        : ((item.output as { files?: unknown[] }).files ?? []);
                      return (
                        <div key={String(item.id ?? item.blockId)}>
                          <p>
                            Discovered files: {files.length}
                          </p>
                          <ul>
                            {files.map((file, fileIndex) => {
                              const record = file && typeof file === "object"
                                ? (file as { relativePath?: unknown; size?: unknown; contentHash?: unknown })
                                : {};
                              const path = typeof record.relativePath === "string" ? record.relativePath : "unknown path";
                              const size = typeof record.size === "number" ? ` · ${record.size} bytes` : "";
                              const hash = typeof record.contentHash === "string" ? ` · ${record.contentHash.slice(0, 19)}` : "";
                              return (
                                <li key={`${String(item.blockId)}-${fileIndex}`}>
                                  {path}{size}{hash}
                                  <button
                                    type="button"
                                    onClick={() => void openPlanPreview({
                                      path,
                                      size: typeof record.size === "number" ? record.size : undefined,
                                      hash: typeof record.contentHash === "string" ? record.contentHash : undefined,
                                      rootId: typeof (record as { rootId?: unknown }).rootId === "string"
                                        ? (record as { rootId: string }).rootId
                                        : undefined,
                                    })}
                                  >
                                    Open plan preview
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      );
                    })}
                </>
              ) : null}
              {planPreview ? (
                <section className="stack">
                  <h3>Plan preview</h3>
                  <p>{planPreview.path}</p>
                  {planPreview.size != null ? <p>{planPreview.size} bytes</p> : null}
                  {planPreview.hash ? <p>Hash {planPreview.hash.slice(0, 19)}</p> : null}
                  {planPreview.loading ? <p>Loading bounded plan preview from the Mac worker.</p> : null}
                  {planPreview.error ? <p>Preview failed: {planPreview.error}</p> : null}
                  {planPreview.content ? <pre>{planPreview.content}</pre> : null}
                  {planPreview.truncated ? <p>Preview truncated at the bounded size limit.</p> : null}
                  <button type="button" onClick={() => setPlanPreview(null)}>
                    Close plan preview
                  </button>
                </section>
              ) : null}
              {session.workflowRun.completedBadge ? <p>Completed workflow</p> : null}
              {session.workflowRun.pendingAttachmentAsk ? (
                <section className="stack">
                  <h3>File changed or missing</h3>
                  <p>A frozen attachment is missing or changed. The runtime will not substitute another file.</p>
                  <p>
                    {session.workflowRun.pendingAttachmentAsk.reason}
                    {session.workflowRun.pendingAttachmentAsk.path ? ` · ${session.workflowRun.pendingAttachmentAsk.path}` : ""}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      void answerWorkflowRun(session.workflowRun!.id, "fail", session.workflowRun!.revision)
                        .then(() => loadSession(session.id))
                        .catch((caught) => setError(requestError(caught, "Attachment decision was rejected")));
                    }}
                  >
                    Fail run
                  </button>
                </section>
              ) : null}
              {session.workflowRun.pendingApproval ? (
                <section className="stack">
                  <h3>Application approval</h3>
                  <p>This is an application gate. It is not a native permission and not a native plan review.</p>
                  {session.workflowRun.pendingApproval.template ? <p>{session.workflowRun.pendingApproval.template}</p> : null}
                  <div className="row">
                    {session.workflowRun.pendingApproval.decisions.map((decision) => (
                      <button
                        key={decision}
                        type="button"
                        onClick={() => {
                          void answerWorkflowRun(session.workflowRun!.id, decision, session.workflowRun!.revision)
                            .then(() => loadSession(session.id))
                            .catch((caught) => setError(requestError(caught, "Approval was rejected")));
                        }}
                      >
                        {decision}
                      </button>
                    ))}
                  </div>
                  <p>Cancel is not approve. A denied decision does not continue the run as success.</p>
                </section>
              ) : null}
              <div className="row">
                <button
                  type="button"
                  disabled={!["queued", "running", "waiting_interaction"].includes(session.workflowRun.status)}
                  onClick={() => {
                    void pauseWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision)
                      .then(() => loadSession(session.id))
                      .catch((caught) => setError(requestError(caught, "Workflow pause was rejected")));
                  }}
                >
                  Pause workflow
                </button>
                <button
                  type="button"
                  disabled={session.workflowRun.status !== "paused_user"}
                  onClick={() => {
                    void resumeWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision)
                      .then(() => loadSession(session.id))
                      .catch((caught) => setError(requestError(caught, "Workflow resume was rejected")));
                  }}
                >
                  Resume workflow
                </button>
                {session.workflowRun.status === "paused_user" && session.workflowRun.cursor?.reason === "severe_error" ? (
                  <button
                    type="button"
                    onClick={() => {
                      void resumeWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, { skipFailed: true })
                        .then(() => loadSession(session.id))
                        .catch((caught) => setError(requestError(caught, "Workflow skip was rejected")));
                    }}
                  >
                    Skip failed block
                  </button>
                ) : null}
              </div>
              {session.workflowRun.status === "paused_user" ? (
                <section className="stack">
                  <h3>Insert prompt while paused</h3>
                  <p>This sends one manual prompt at the current safe boundary. Remaining reserved workflow turns keep their order.</p>
                  <label>
                    Inserted prompt
                    <textarea value={insertDraft} onChange={(event) => setInsertDraft(event.target.value)} />
                  </label>
                  <button
                    type="button"
                    disabled={insertDraft.trim() === ""}
                    onClick={() => {
                      const text = insertDraft.trim();
                      void insertPausedWorkflowRun(session.workflowRun!.id, {
                        expectedRevision: session.workflowRun!.revision,
                        text,
                        clientMessageId: `insert-${Date.now()}`,
                      })
                        .then(() => {
                          setInsertDraft("");
                          return loadSession(session.id);
                        })
                        .catch((caught) => setError(requestError(caught, "Pause-and-insert was rejected")));
                    }}
                  >
                    Insert prompt while paused
                  </button>
                </section>
              ) : null}
              <div className="row">
                <button
                  type="button"
                  disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
                  onClick={() => {
                    void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                      cancelUnsent: true,
                      cancelActive: false,
                    })
                      .then(() => loadSession(session.id))
                      .catch((caught) => setError(requestError(caught, "Cancel unsent workflow prompts was rejected")));
                  }}
                >
                  Cancel unsent workflow prompts
                </button>
                <button
                  type="button"
                  disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
                  onClick={() => {
                    void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                      cancelUnsent: false,
                      cancelActive: true,
                    })
                      .then(() => loadSession(session.id))
                      .catch((caught) => setError(requestError(caught, "Cancel active turn was rejected")));
                  }}
                >
                  Cancel active turn
                </button>
                <button
                  type="button"
                  disabled={["failed", "completed", "cancelled"].includes(session.workflowRun.status)}
                  onClick={() => {
                    void cancelWorkflowRun(session.workflowRun!.id, session.workflowRun!.revision, {
                      cancelUnsent: true,
                      cancelActive: true,
                    })
                      .then(() => loadSession(session.id))
                      .catch((caught) => setError(requestError(caught, "Workflow cancel was rejected")));
                  }}
                >
                  Cancel workflow
                </button>
              </div>
              <p>Pause waits at the next durable boundary. Cancel unsent leaves an in-flight turn running and does not send later prompts. Cancel of the active turn is a separate action and waits for the native outcome. Cancel does not roll back work already changed.</p>
              {(runDetail?.remainingModifications ?? []).length > 0 ? (
                <p>Remaining modifications stay in the repositories. Recovery is explicit. There is no automatic rollback.</p>
              ) : null}
            </section>
          ) : null}

          <h2>Transcript</h2>
          <p>This is a reduced transcript. Diffs, terminal output, tool logs, and deltas are not stored.</p>
          {messages.length === 0 ? <p>No messages yet.</p> : null}
          <ul className="device-list">
            {messages.map((message) => (
              <li key={message.id} className="transcript-item">
                <p>
                  #{message.sequence} {message.role} · {message.finalStatus ?? "accepted"} · {message.createdAt}
                  {message.durationMs != null ? ` · ${message.durationMs} ms` : ""}
                  {message.origin === "workflow" ? " · workflow prompt" : ""}
                  {message.blockId ? ` · block ${message.blockId}` : ""}
                </p>
                <p>{message.content}</p>
                {message.modelId || message.mode ? (
                  <p>
                    Model: {message.modelId ?? "unknown"} · Mode: {message.mode ?? "unknown"}
                    {message.modelSpeed ? ` · Speed: ${message.modelSpeed}` : ""}
                  </p>
                ) : null}
                {message.attachmentRefs && message.attachmentRefs.length > 0 ? (
                  <p>
                    Attachments: {message.attachmentRefs.map((ref) => `${ref.rootId ? `${ref.rootId}:` : ""}${ref.relativePath}`).join(", ")}
                  </p>
                ) : null}
                {message.artifact?.relativePath ? (
                  <p>
                    Plan artifact: {message.artifact.relativePath} · {message.artifact.size} bytes · {message.artifact.contentHash.slice(0, 12)}
                    <button
                      type="button"
                      onClick={() => void openPlanPreview({
                        path: message.artifact!.relativePath,
                        size: message.artifact!.size,
                        hash: message.artifact!.contentHash,
                        rootId: message.artifact!.rootId,
                      })}
                    >
                      Open plan preview
                    </button>
                  </p>
                ) : null}
                {message.errorSummary ? <p>Error: {message.errorSummary}</p> : null}
                {message.role === "assistant" ? (
                  message.usage ? <p>Usage: {JSON.stringify(message.usage)}</p> : <p>Usage: not reported</p>
                ) : null}
                <button type="button" onClick={() => void copyText(message.id, message.content)}>
                  {message.role === "owner" ? "Copy prompt" : "Copy result"}
                </button>
              </li>
            ))}
          </ul>
          {copied ? <p>Copied.</p> : null}
          {copyFallback ? (
            <label>
              Selected text
              <textarea readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} />
            </label>
          ) : null}

          <h2>Queue</h2>
          {(queue?.recovering ?? []).map((item) => (
            <p key={item.id} className="queue-item">
              Recovering: {item.status} · {item.prompt ?? "pending prompt"} · {item.errorSummary ?? "needs recovery"}
            </p>
          ))}
          {queue?.active ? (
            <p className="queue-item">
              Active: {queue.active.status} · {queue.active.origin === "workflow" || queue.active.runId ? "generated" : "manual"} · {queue.active.prompt}
              {queue.active.blockId ? ` · block ${queue.active.blockId}` : ""}
              {queue.active.durationMs != null ? ` · ${queue.active.durationMs} ms` : ""}
              {queue.active.errorSummary ? ` · ${queue.active.errorSummary}` : ""}
              {queue.active.usage ? ` · usage recorded` : ""}
            </p>
          ) : (
            <p>No active turn.</p>
          )}
          <ol>
            {(() => {
              const pending = queue?.pending ?? [];
              const generated = (runDetail?.progress?.sequence ?? []).filter((item) => {
                const blockId = String(item.blockId ?? "");
                const listed = new Set([
                  String(queue?.active?.blockId ?? ""),
                  ...pending.map((entry) => String(entry.blockId ?? "")),
                ]);
                return ["queued", "pending", "waiting", "waiting_dynamic"].includes(String(item.status)) && blockId !== "" && !listed.has(blockId);
              });
              const rows = [
                ...pending.map((item) => ({ kind: "pending" as const, item })),
                ...generated.map((item) => ({ kind: "generated" as const, item })),
              ];
              return rows.slice(queuePage * sequencePageSize, (queuePage + 1) * sequencePageSize).map((row) => {
                if (row.kind === "pending") {
                  const item = row.item;
                  return (
                    <li key={item.id}>
                      {item.status}: {item.origin === "workflow" || item.runId ? "generated" : "manual"} · {item.prompt}
                      {item.blockId ? ` · block ${item.blockId}` : ""}
                      <button type="button" onClick={() => void mutateControl("cancel-unsent", item.id)}>
                        Cancel unsent
                      </button>
                    </li>
                  );
                }
                const item = row.item;
                return (
                  <li key={`generated-${String(item.frame ?? "")}-${String(item.blockId)}`}>
                    {String(item.status)}: generated · {String(item.label ?? item.blockId)} · block {String(item.blockId)}
                    {item.iteration ? ` · iteration ${String(item.iteration)}` : ""}
                  </li>
                );
              });
            })()}
          </ol>
          {((queue?.pending?.length ?? 0) + (runDetail?.progress?.sequence ?? []).filter((item) => ["queued", "pending", "waiting", "waiting_dynamic"].includes(String(item.status))).length) > sequencePageSize ? (
            <div className="row">
              <button type="button" disabled={queuePage === 0} onClick={() => setQueuePage((page) => Math.max(0, page - 1))}>
                Previous queue page
              </button>
              <button
                type="button"
                disabled={
                  (queuePage + 1) * sequencePageSize >=
                  (queue?.pending?.length ?? 0) +
                    (runDetail?.progress?.sequence ?? []).filter((item) =>
                      ["queued", "pending", "waiting", "waiting_dynamic"].includes(String(item.status)),
                    ).length
                }
                onClick={() => setQueuePage((page) => page + 1)}
              >
                Next queue page
              </button>
            </div>
          ) : null}
          {(queue?.cancelledUnsent ?? []).length > 0 ? (
            <>
              <p>Cancelled unsent items remain visible and were not executed.</p>
              <ul>
                {(queue?.cancelledUnsent ?? []).map((item) => (
                  <li key={item.id}>
                    {item.status}: {item.prompt}
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          <form
            className="composer stack"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const modelField = form.elements.namedItem("model");
              void send(modelField instanceof HTMLSelectElement ? modelField.value : modelId, mode);
            }}
          >
            <label>
              Prompt
              <textarea
                ref={textareaRef}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setDraftRevision((current) => current + 1);
                  localStorage.setItem(draftKey(session.id), event.target.value);
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    const form = event.currentTarget.form;
                    const modelField = form?.elements.namedItem("model");
                    void send(modelField instanceof HTMLSelectElement ? modelField.value : modelId, mode);
                  }
                }}
              />
            </label>
            <label>
              Model
              <select name="model" value={modelId} onChange={(event) => setModelId(event.target.value)}>
                {(catalogue?.models ?? [{ id: "grok-4.7" }]).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id}
                  </option>
                ))}
                {catalogue && !catalogue.models.some((item) => item.id === modelId) ? (
                  <option value={modelId}>{modelId}</option>
                ) : null}
              </select>
            </label>
            <label>
              Mode
              <select name="mode" value={modeChoice} onChange={(event) => void chooseMode(event.target.value)}>
                <optgroup label="Native modes">
                  {(catalogue?.modes ?? [{ id: "agent" }, { id: "plan" }]).map((item) => (
                    <option key={`native:${item.id}`} value={`native:${item.id}`}>
                      {item.id} · native
                    </option>
                  ))}
                  {catalogue && !catalogue.modes.some((item) => item.id === mode) && !workflowSelected ? (
                    <option value={`native:${mode}`}>{mode} · native</option>
                  ) : null}
                </optgroup>
                <optgroup label="Custom workflows">
                  {workflows.map((item) => (
                    <option key={item.id} value={encodeComposerSelection({ kind: "workflow", definitionId: item.id, version: item.currentVersion })}>
                      {item.name} · workflow
                    </option>
                  ))}
                  {selected?.kind === "workflow" && !workflows.some((item) => item.id === selected.definitionId && item.currentVersion === selected.version) ? (
                    <option value={modeChoice}>
                      Selected workflow · workflow
                    </option>
                  ) : null}
                </optgroup>
              </select>
            </label>
            {workflowSelected && selected?.kind === "workflow" ? (
              <section className="stack">
                <p>
                  Custom workflow {selected.definitionId} version {selected.version}. Native mode ids and workflow ids stay distinct even if labels
                  collide.
                </p>
                <p>Input context uses the composer prompt as userPrompt. Declared inputs are validated before start.</p>
                {workflowInputs.length === 0 ? <p>This workflow declares no extra inputs.</p> : null}
                {workflowInputs.map((input) => (
                  <label key={input.name}>
                    {input.name} ({input.type}
                    {input.required ? ", required" : ""})
                    {input.type === "bool" ? (
                      <select
                        value={workflowParams[input.name] ?? "false"}
                        onChange={(event) => setWorkflowParams((current) => ({ ...current, [input.name]: event.target.value }))}
                      >
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </select>
                    ) : (
                      <input
                        value={workflowParams[input.name] ?? ""}
                        onChange={(event) => setWorkflowParams((current) => ({ ...current, [input.name]: event.target.value }))}
                      />
                    )}
                  </label>
                ))}
                {paramIssues.length > 0 ? (
                  <ul>
                    {paramIssues.map((issue) => (
                      <li key={issue.name}>{issue.message}</li>
                    ))}
                  </ul>
                ) : (
                  <p>Declared inputs match the required types.</p>
                )}
                <p>Allowed actions stay within this session and the frozen project scope. Workflow execution cannot change credential or project scope.</p>
                <button
                  type="button"
                  disabled={sending || draft.trim() === "" || session.archivedAt !== null || paramIssues.length > 0 || workflowDeferred}
                  onClick={() => void startWorkflow()}
                >
                  Start workflow
                </button>
                {workflowDeferred ? (
                  <p>This published workflow contains blocks that cannot start yet.</p>
                ) : (
                  <p>Start pins the published version and creates one durable run. Each generated prompt is dispatched as one native turn in this session.</p>
                )}
              </section>
            ) : null}
            <label>
              Speed
              <select value="standard" disabled>
                <option value="standard">standard</option>
              </select>
            </label>
            {catalogue && (!catalogue.models.some((item) => item.id === modelId) || (!workflowSelected && !catalogue.modes.some((item) => item.id === mode))) ? (
              <p role="alert">The selected model or mode is not available (unsupported_capability).</p>
            ) : null}
            {catalogue?.limitations?.length ? <p>Capability limits: {catalogue.limitations.join("; ")}</p> : null}
            <div className="row">
              <button
                type="submit"
                disabled={
                  sending ||
                  draft.trim() === "" ||
                  session.archivedAt !== null ||
                  workflowSelected ||
                  (session.state === "awaiting_plan_review" && mode === "agent")
                }
              >
                {sending ? "Sending…" : "Send"}
              </button>
              <ComposerAttach
                session={session}
                draft={draft}
                setDraft={(value) => {
                  setDraft(value);
                  localStorage.setItem(draftKey(session.id), value);
                }}
                draftRevision={draftRevision}
                bumpDraftRevision={() => setDraftRevision((current) => current + 1)}
                textareaRef={textareaRef}
                disabled={session.archivedAt !== null}
                onAttachmentChange={setAttachmentId}
              />
              <button type="button" onClick={() => void mutateControl("pause")}>
                Pause
              </button>
              <button type="button" onClick={() => void mutateControl("resume")}>
                Resume
              </button>
              {session.blockedReason === "dirty_baseline" ? (
                <button
                  type="button"
                  onClick={() => {
                    void approveDirtyBaseline(session.id, session.revision)
                      .then((updated) => {
                        setSession(updated);
                        setError(null);
                      })
                      .catch((caught) => setError(requestError(caught, "Dirty baseline approval was rejected")));
                  }}
                >
                  Approve dirty baseline
                </button>
              ) : null}
              <button type="button" onClick={() => void mutateControl("cancel")}>
                Stop / cancel
              </button>
            </div>
            <p>Composer text is a follow-up. It is never treated as an answer to a native request.</p>
            <p>Pause waits for a safe turn boundary. Stop / cancel is a separate action and does not roll back completed work.</p>
            <p>Native Grok turns use the local ACP adapter. Fixture runtime is test-only and is not production Grok proof.</p>
          </form>
        </>
      ) : null}
    </section>
  );
}
