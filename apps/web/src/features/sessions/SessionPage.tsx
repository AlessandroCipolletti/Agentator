import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  decodeComposerSelection,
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
  fetchWorkflow,
  fetchWorkflows,
  fetchWorkspace,
  approveDirtyBaseline,
  patchSession,
  pauseSession,
  recoverSession,
  resumeSession,
  sendMessage,
  previewWorkflowRun,
} from "../../api/client";
import { defaultParamValues, encodeWorkflowInputs, programHasDeferredBlocks, publishedInputs, validateWorkflowParams } from "../workflows";
import { ConversationComposer } from "./ConversationComposer";
import { ConversationHeader } from "./ConversationHeader";
import { ConversationTranscript } from "./ConversationTranscript";
import { PromptQueue } from "./PromptQueue";
import { SessionDetails } from "./SessionDetails";
import { SessionDetailsFrame } from "./SessionDetailsFrame";
import {
  draftKey,
  folderName,
  isDefaultSessionTitle,
  isWorkspaceScope,
  newDraftKey,
  readStoredDraft,
  titleFromPrompt,
} from "./conversationHelpers";

function readDraft(sessionId: string): string {
  return readStoredDraft(draftKey(sessionId));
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
  const [titleTouched, setTitleTouched] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftRevision, setDraftRevision] = useState(0);
  const [attachmentId, setAttachmentId] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const detailsButtonRef = useRef<HTMLButtonElement | null>(null);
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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(true);
  const [loadingSession, setLoadingSession] = useState(Boolean(sessionId));
  const sequencePageSize = 20;
  const stickToBottomRef = useRef(true);
  const scrollTopRef = useRef(0);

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
    setDetailsOpen(true);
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
      void fetchWorkflows("archive=active&saved=1")
        .then((items) => {
          setWorkflows(items.filter((item) => !item.archived && item.saved));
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
    setSession((current) => (current?.id === sessionId ? current : null));
    setMessages([]);
    setQueue(null);
    setInteractions([]);
    setRunDetail(null);
    setError(null);
    setCopied(null);
    setCopyFallback(null);
    setPlanPreview(null);
    setQueuePage(0);
    setSequencePage(0);
    setLoadingSession(true);
    setAttachmentId(null);
    setRecording(false);
    setDraft(readDraft(sessionId));
    stickToBottomRef.current = true;
    scrollTopRef.current = 0;
  }, [sessionId]);

  useLayoutEffect(() => {
    if (!sessionId) return;
    if (search.get("block") || search.get("interaction")) return;
    const pane = transcriptRef.current;
    if (!pane) return;
    stickToBottomRef.current = true;
    pane.scrollTop = pane.scrollHeight;
    scrollTopRef.current = pane.scrollTop;
  }, [sessionId, search]);

  useEffect(() => {
    if (!sessionId) return;
    const load = (initial = false) =>
      loadSession(sessionId)
        .then(() => setLoadingSession(false))
        .catch(() => {
          setLoadingSession(false);
          if (initial) {
            setSession(null);
            setError("Session could not be loaded.");
          }
        });
    void load(true);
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
    const pane = transcriptRef.current;
    if (!pane) return;
    const onScroll = () => {
      stickToBottomRef.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 96;
      scrollTopRef.current = pane.scrollTop;
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => pane.removeEventListener("scroll", onScroll);
  }, [sessionId, messages.length]);

  useLayoutEffect(() => {
    const pane = transcriptRef.current;
    if (!pane) return;
    if (search.get("block") || search.get("interaction")) return;
    if (stickToBottomRef.current) {
      pane.scrollTop = pane.scrollHeight;
      scrollTopRef.current = pane.scrollTop;
      return;
    }
    pane.scrollTop = scrollTopRef.current;
  }, [messages, queue, runDetail, interactions, search]);

  useEffect(() => {
    const blockId = search.get("block");
    if (!blockId) return;
    setQueueOpen(true);
    const node = document.getElementById(`block-${blockId}`) ?? document.getElementById(`queue-block-${blockId}`);
    node?.scrollIntoView({ block: "center" });
  }, [search, messages, queue, runDetail]);

  useEffect(() => {
    if (sessionId) return;
    setSession(null);
    setMessages([]);
    setQueue(null);
    setInteractions([]);
    setRunDetail(null);
    setTitle("");
    setTitleTouched(false);
    setMode("agent");
    setModeChoice("native:agent");
    setModelId("grok-4.7");
    setWorkflowInputs([]);
    setWorkflowParams({});
    setAttachmentId(null);
    setDetailsOpen(false);
    setLoadingSession(false);
    composerSessionRef.current = null;
    setDraft(readStoredDraft(newDraftKey(createProjectId)));
    setError(null);
    if (!createProjectId) {
      setProject(null);
      return;
    }
    setProject(null);
    void fetchProject(createProjectId)
      .then(setProject)
      .catch(() => {
        setProject(null);
        setError("Project could not be loaded.");
      });
  }, [sessionId, createProjectId]);

  const snapshot = session?.scopeSnapshot;
  const running = session ? !["idle", "ready"].includes(session.state) : false;
  const canChangeProfile = !!session && (["idle", "ready"].includes(session.state) || (session.state === "quota_blocked" && !session.rehydrationRequired));
  const reachability = workspace?.worker?.reachability ?? "offline";
  const canRebind = !!session && !running && session.archivedAt === null && reachability === "online";
  const canCreate =
    !createProjectId || (!!project && project.archivedAt === null && !project.brokenRoots && (project.roots ?? []).every((root) => root.status === "available"));
  const waiting =
    session?.state === "awaiting_answer" ||
    session?.state === "awaiting_permission" ||
    session?.state === "awaiting_plan_review";
  const showRunning = reachability === "online" && session?.state === "running";
  const showQueued = session?.state === "queued";
  const showWaiting = reachability === "online" && waiting;
  const workspaceScope = isWorkspaceScope(snapshot?.kind, session?.projectId ?? createProjectId);
  const workerName = workspace?.worker?.approvedName || "Local Mac";

  const scopeChips = useMemo(() => {
    if (workspaceScope) {
      const label = workspace?.workspace?.displayLabel || workspace?.workspace?.rootRef || "Workspace";
      return [folderName(label)];
    }
    const roots = snapshot?.roots ?? project?.roots ?? [];
    return roots.map((root) => folderName(root.relativePath)).filter(Boolean);
  }, [workspaceScope, workspace?.workspace?.displayLabel, workspace?.workspace?.rootRef, snapshot?.roots, project?.roots]);

  const lifecycle = useMemo(() => {
    if (!session) return null;
    return {
      completed: session.completedCount ?? 0,
      queued: session.queuedCount ?? 0,
      promptCount: session.promptCountKnown === false ? "unknown" : String(session.promptCount ?? 0),
    };
  }, [session]);

  function persistDraft(value: string) {
    setDraft(value);
    setDraftRevision((current) => current + 1);
    try {
      if (sessionId) localStorage.setItem(draftKey(sessionId), value);
      else if (session) localStorage.setItem(draftKey(session.id), value);
      else localStorage.setItem(newDraftKey(createProjectId), value);
    } catch {
      // Draft persistence is best-effort in private mode.
    }
  }

  async function create(prompt?: string): Promise<SessionRecord | null> {
    const explicitTitle = titleTouched ? title.trim() : "";
    const autoTitle = prompt ? titleFromPrompt(prompt) : "";
    const resolvedTitle = explicitTitle || autoTitle;
    try {
      const created = await createSession(
        createProjectId
          ? { projectId: createProjectId, title: resolvedTitle || undefined, firstPrompt: prompt || undefined, profileAlias }
          : { title: resolvedTitle || "Global session", firstPrompt: prompt || undefined, profileAlias },
      );
      if (draft) localStorage.setItem(draftKey(created.id), draft);
      localStorage.removeItem(newDraftKey(createProjectId));
      setError(null);
      return created;
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Session could not be created (${reason}).` : "Session could not be created. Missing or moved roots fail closed.");
      return null;
    }
  }

  async function ensureSession(prompt?: string): Promise<SessionRecord | null> {
    if (session) {
      if (prompt && !titleTouched && isDefaultSessionTitle(session.title) && messages.length === 0) {
        const nextTitle = titleFromPrompt(prompt);
        if (nextTitle) {
          try {
            const updated = await patchSession(session.id, { expectedRevision: session.revision, title: nextTitle });
            setSession(updated);
            setTitle(updated.title);
            return updated;
          } catch {
            return session;
          }
        }
      }
      return session;
    }
    if (!canCreate) {
      setError("This conversation cannot be created until the project roots are available.");
      return null;
    }
    const created = await create(prompt);
    if (!created) return null;
    setSession(created);
    setTitle(created.title);
    return created;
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
  }, [workflows, workflowsLoaded, selected?.kind, selected?.kind === "workflow" ? selected.definitionId : ""]);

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
      const loaded = await fetchWorkflow(next.definitionId);
      if (seq !== chooseSeqRef.current) return;
      const workflowProgram = loaded.program;
      if (!workflowProgram) throw new Error("missing");
      const inputs = publishedInputs(workflowProgram);
      setWorkflowInputs(inputs);
      setWorkflowParams(defaultParamValues(inputs));
      setWorkflowDeferred(programHasDeferredBlocks(workflowProgram));
      setError(null);
    } catch {
      if (seq !== chooseSeqRef.current) return;
      setWorkflowInputs([]);
      setWorkflowParams({});
      setWorkflowDeferred(true);
      setError("The selected workflow could not be loaded.");
    }
  }

  async function send(nextModel = modelId, nextMode = mode) {
    if (sending || draft.trim() === "") return;
    if (workflowSelected) {
      await startWorkflow();
      return;
    }
    const current = await ensureSession(draft);
    if (!current) return;
    if (current.state === "awaiting_plan_review" && nextMode === "agent") {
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
      const fresh = await fetchConversation(current.id);
      await sendMessage(current.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
      setDraft("");
      setAttachmentId(null);
      localStorage.removeItem(draftKey(current.id));
      setPendingKey(null);
      setPendingClientId(null);
      if (!sessionId) {
        navigate(`/sessions/${current.id}`);
      } else {
        await loadSession(current.id);
      }
      setError(null);
    } catch (caught) {
      const status = (caught as Error & { status?: number }).status;
      try {
        const fresh = await fetchConversation(current.id);
        setSession(fresh);
        if (status === 409) {
          await sendMessage(current.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
          setDraft("");
          setAttachmentId(null);
          localStorage.removeItem(draftKey(current.id));
          setPendingKey(null);
          setPendingClientId(null);
          if (!sessionId) navigate(`/sessions/${current.id}`);
          else await loadSession(current.id);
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
          : reason === "attachment_unsupported" || reason === "attachments_unsupported"
            ? "Native transport attaches one file. Extra required attachments cannot be sent (attachment_unsupported)."
            : requestError(caught, "Send failed. Retry uses the same idempotency key"),
      );
      if (!sessionId) navigate(`/sessions/${current.id}`);
    } finally {
      setSending(false);
    }
  }

  async function startWorkflow() {
    if (sending || draft.trim() === "" || selected?.kind !== "workflow") return;
    const current = await ensureSession(draft);
    if (!current) return;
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
        inputs: encodeWorkflowInputs(workflowInputs, workflowParams),
      },
      model: { id: modelId, speed: "standard" },
      catalogueRevision: catalogue?.revision,
      attachmentIds: attachmentId ? [attachmentId] : [],
      clientMessageId,
    };
    try {
      const fresh = await fetchConversation(current.id);
      await sendMessage(current.id, { ...payload, expectedSessionRevision: fresh.revision }, key);
      setDraft("");
      setAttachmentId(null);
      localStorage.removeItem(draftKey(current.id));
      setPendingKey(null);
      setPendingClientId(null);
      if (!sessionId) navigate(`/sessions/${current.id}`);
      else await loadSession(current.id);
      setError(null);
    } catch (caught) {
      const reason = (caught as Error & { reason?: string }).reason;
      setError(reason ? `Workflow start was rejected (${reason}).` : requestError(caught, "Workflow start failed. Retry uses the same idempotency key"));
      if (!sessionId) navigate(`/sessions/${current.id}`);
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

  const heading = session
    ? session.title
    : sessionId
      ? loadingSession
        ? "Loading conversation…"
        : "Conversation"
      : "New conversation";
  const emptyTitle = sessionId
    ? loadingSession
      ? "Loading conversation…"
      : session
        ? "No messages yet."
        : "Session could not be loaded."
    : "Start a new conversation";
  const emptyBody = sessionId
    ? session
      ? "Send a prompt to start this conversation."
      : loadingSession
        ? "The conversation is loading from the control plane."
        : "Reload the page or open the conversation again from the sidebar."
    : workspaceScope
      ? "This agent has a fresh context and access to the workspace root."
      : `This agent has a fresh context and access to the repositories in ${project?.name ?? "this project"}.`;
  const offline = reachability !== "online";
  const showNewConversation = !sessionId && !session;

  return (
    <section className="conversation-shell">
      <ConversationHeader
        title={heading}
        session={session}
        reachability={reachability}
        workerName={workerName}
        scopeChips={scopeChips}
        workspaceScope={workspaceScope}
        detailsOpen={detailsOpen}
        detailsButtonRef={detailsButtonRef}
        statusLabel={
          session
            ? undefined
            : sessionId
              ? loadingSession
                ? "Loading"
                : "Unavailable"
              : "New session"
        }
        onToggleDetails={() => setDetailsOpen((open) => !open)}
        onArchive={() => {
          if (running && !confirmArchive) {
            setDetailsOpen(true);
            setError("Confirm archive of a running session in conversation details.");
            return;
          }
          void save({ archived: true, confirmArchive: running ? confirmArchive : true });
        }}
        onRestore={() => void save({ archived: false })}
      />
      {error ? (
        <div className="banner banner-error conversation-banner" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {showNewConversation && createProjectId ? (
        <p className="conversation-banner">
          Project: {project ? <Link to={`/project/${project.id}`}>{project.name}</Link> : createProjectId}
        </p>
      ) : null}
      {showNewConversation && project?.brokenRoots ? <p className="conversation-banner">This project has a broken root. The nearest parent is not used as a fallback.</p> : null}
      {showNewConversation && project?.archivedAt ? <p className="conversation-banner">Archived projects cannot start a new session.</p> : null}
      {sessionId && loadingSession && !session ? <p className="conversation-banner">Loading conversation…</p> : null}
      {sessionId && !loadingSession && !session ? <p className="conversation-banner">Session could not be loaded.</p> : null}
      <div className={session && queueOpen ? "conversation-body" : "conversation-body queue-collapsed"}>
        <div className="conversation-main">
          <div className="conversation-transcript" ref={transcriptRef}>
            <div className="conversation-status-stack">
            {offline && (session || showNewConversation) ? (
              <div className="notice warn conversation-offline" role="status">
                The local worker is offline. Your prompt is saved and will be dispatched when the Mac reconnects.
              </div>
            ) : null}
            {session?.recovery ? (
              <div className="recovery-banner">
                <p>
                  {session.recovery.classification === "uncertain"
                    ? "The native outcome is uncertain. Blind retry is not offered."
                    : `Recovery needed: ${session.recovery.classification}.`}{" "}
                  The native or Git outcome is not safe to retry automatically. Exactly-once external side effects are not guaranteed.
                </p>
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
                  <button type="button" onClick={() => setDetailsOpen(true)}>
                    Open recovery actions
                  </button>
                </div>
              </div>
            ) : null}
            {session?.state === "quota_blocked" ? (
              <div className="recovery-banner" role="status">
                <p>
                  The selected credential reached its available quota.
                  {session.rehydrationRequired
                    ? " Explicit rehydration is required before another authorized profile can continue."
                    : " No eligible backup is assumed. The next prompt stays saved until a credential becomes available."}
                  {session.quotaResetAt ? ` Confirmed retry/reset: ${session.quotaResetAt}.` : " No confirmed retry/reset time is recorded."}
                </p>
                <div className="row">
                  <Link to="/settings/credentials" className="btn-secondary">
                    Manage credentials
                  </Link>
                  {session.rehydrationRequired ? (
                    <button type="button" onClick={() => setDetailsOpen(true)}>
                      Rehydrate explicitly
                    </button>
                  ) : (
                    <button type="button" onClick={() => void mutateControl("resume")}>
                      Retry
                    </button>
                  )}
                </div>
              </div>
            ) : null}
            {session?.state === "paused" ? (
              <div className="notice warn" role="status">
                <p>The session is paused by the owner. Resume continues the retained queue.</p>
                {session.rehydrationRequired ? (
                  <button type="button" onClick={() => setDetailsOpen(true)}>
                    Rehydrate explicitly
                  </button>
                ) : (
                  <button type="button" onClick={() => void mutateControl("resume")}>
                    Resume
                  </button>
                )}
              </div>
            ) : null}
            {session?.blockedReason === "dirty_baseline" ? (
              <div className="notice warn" role="status">
                <p>Unrelated dirty files are present. Approve a safe separation strategy before mutating work continues. Existing changes are never stashed, reset, or cleaned automatically.</p>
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
              </div>
            ) : null}
            {session?.state === "offline" || session?.blockedReason === "worker_offline" ? (
              <div className="notice warn" role="status">
                The worker is offline. Queued jobs are retained. This is not a user pause or a quota pause.
              </div>
            ) : null}
            {session?.blockedReason === "severe_error" || session?.workflowRun?.cursor?.reason === "severe_error" ? (
              <div className="recovery-banner" role="status">
                <p>A severe error paused the remaining workflow. Resume retries only a verified never-started dispatch. Skip with audit does not count as success. Cancel stops the run.</p>
                <button type="button" onClick={() => setDetailsOpen(true)}>
                  Open recovery actions
                </button>
              </div>
            ) : null}
            </div>
            <ConversationTranscript
              messages={messages}
              emptyTitle={emptyTitle}
              emptyBody={emptyBody}
              showEmptyScope={showNewConversation}
              scopeChips={scopeChips}
              workspaceScope={workspaceScope}
              copied={copied}
              copyFallback={copyFallback}
              recording={recording}
              interactions={session ? interactions : []}
              workerOnline={reachability === "online"}
              focusId={search.get("interaction")}
              focusBlockId={search.get("block")}
              onCopy={(id, content) => void copyText(id, content)}
              onOpenPlan={(next) => void openPlanPreview(next)}
              onInteractionChanged={async () => {
                if (sessionId) await loadSession(sessionId);
              }}
            />
          </div>
          {showNewConversation ? (
            <div className="conversation-create-bar">
              <label>
                Title
                <input
                  value={title}
                  onChange={(event) => {
                    setTitleTouched(true);
                    setTitle(event.target.value);
                  }}
                  placeholder="Optional title"
                />
              </label>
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
            </div>
          ) : null}
          <ConversationComposer
            session={session}
            draft={draft}
            draftRevision={draftRevision}
            textareaRef={textareaRef}
            modelId={modelId}
            mode={mode}
            modeChoice={modeChoice}
            workflows={workflows}
            catalogue={catalogue}
            sending={sending}
            workflowSelected={workflowSelected}
            selectedWorkflow={selected?.kind === "workflow" ? { definitionId: selected.definitionId } : null}
            workflowInputs={workflowInputs}
            workflowParams={workflowParams}
            paramIssues={paramIssues}
            workflowDeferred={workflowDeferred}
            archived={session?.archivedAt != null || Boolean(sessionId && !session)}
            createBlocked={showNewConversation && !canCreate}
            onDraftChange={persistDraft}
            onBumpDraft={() => setDraftRevision((current) => current + 1)}
            onModelChange={setModelId}
            onModeChange={(value) => void chooseMode(value)}
            onWorkflowParam={(name, value) => setWorkflowParams((current) => ({ ...current, [name]: value }))}
            onSend={(nextModel, nextMode) => void send(nextModel, nextMode)}
            onStartWorkflow={() => void startWorkflow()}
            onAttachmentChange={setAttachmentId}
            attachmentId={attachmentId}
            onRecordingChange={setRecording}
            onNeedSession={() => {
              void ensureSession().then((created) => {
                if (created && !sessionId) navigate(`/sessions/${created.id}`);
              });
            }}
          />
        </div>
        {session ? (
          <PromptQueue
            open={queueOpen}
            session={session}
            queue={queue}
            runDetail={runDetail}
            workflowName={workflows.find((item) => item.id === session.workflowRun?.definitionId)?.name ?? null}
            reachability={reachability}
            queuePage={queuePage}
            sequencePageSize={sequencePageSize}
            focusBlockId={search.get("block")}
            onToggle={() => setQueueOpen((open) => !open)}
            onQueuePage={setQueuePage}
            onPause={() => void mutateControl("pause")}
            onResume={() => void mutateControl("resume")}
            onStop={() => void mutateControl("cancel")}
            onCancelUnsent={(turnId) => void mutateControl("cancel-unsent", turnId)}
          />
        ) : null}
      </div>
      {detailsOpen && session ? (
        <SessionDetails
          session={session}
          project={project}
          workspace={workspace}
          reachability={reachability}
          title={title}
          profiles={profiles}
          canChangeProfile={canChangeProfile}
          canRebind={canRebind}
          running={running}
          confirmArchive={confirmArchive}
          lifecycle={lifecycle}
          showRunning={showRunning}
          showWaiting={!!showWaiting}
          showQueued={!!showQueued}
          waiting={!!waiting}
          runDetail={runDetail}
          sequencePage={sequencePage}
          sequencePageSize={sequencePageSize}
          planPreview={planPreview}
          insertDraft={insertDraft}
          onTitle={(value) => {
            setTitleTouched(true);
            setTitle(value);
          }}
          onConfirmArchive={setConfirmArchive}
          onSave={(extra) => void save(extra)}
          onRecover={(action) => void recover(action)}
          onSession={setSession}
          onError={setError}
          onReload={async () => {
            if (sessionId) await loadSession(sessionId);
          }}
          onOpenPlan={(next) => void openPlanPreview(next)}
          onClosePlan={() => setPlanPreview(null)}
          onSequencePage={setSequencePage}
          onInsertDraft={setInsertDraft}
          requestError={requestError}
          onClose={() => setDetailsOpen(false)}
          anchorRef={detailsButtonRef}
        />
      ) : null}
      {detailsOpen && !session ? (
        <SessionDetailsFrame subtitle="New session" onClose={() => setDetailsOpen(false)} anchorRef={detailsButtonRef}>
          <section className="session-details-section">
            <h3>Session</h3>
            <dl className="session-details-grid">
              <div>
                <dt>Worker status</dt>
                <dd>
                  <strong>{reachability}</strong>
                </dd>
              </div>
              <div>
                <dt>Last heartbeat</dt>
                <dd>{workspace?.worker?.lastHeartbeatAt ?? "never"}</dd>
              </div>
            </dl>
            <label>
              Title
              <input
                value={title}
                onChange={(event) => {
                  setTitleTouched(true);
                  setTitle(event.target.value);
                }}
                placeholder="Optional title"
              />
            </label>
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
          </section>
          <p className="muted-copy">Native Grok turns use the local ACP adapter. Fixture runtime is test-only and is not production Grok proof.</p>
        </SessionDetailsFrame>
      ) : null}
    </section>
  );
}
