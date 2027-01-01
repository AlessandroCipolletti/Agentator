import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { CredentialsData, DiagnosticsData, WorkspaceData } from "@agentator/contracts";
import { fetchCredentials, fetchDiagnostics, fetchWorkspace } from "../../api/client";

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function reachabilityClass(value: string): string {
  if (value === "online") return "pill ok";
  if (value === "stale") return "pill warn";
  return "pill err";
}

export function WorkerStatusPanel() {
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsData | null>(null);
  const [credentials, setCredentials] = useState<CredentialsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [checkStatus, setCheckStatus] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<WorkspaceData | null> => {
    try {
      const [nextWorkspace, nextDiagnostics, nextCredentials] = await Promise.all([
        fetchWorkspace(),
        fetchDiagnostics().catch(() => null),
        fetchCredentials().catch(() => null),
      ]);
      setWorkspace(nextWorkspace);
      setDiagnostics(nextDiagnostics);
      setCredentials(nextCredentials);
      setError(null);
      return nextWorkspace;
    } catch {
      setError("Worker status is unavailable.");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  const onCheckConnection = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    setCheckStatus("Checking connection…");
    try {
      const nextWorkspace = await reload();
      if (!nextWorkspace) {
        setCheckStatus("Connection check failed. Worker status is unavailable.");
        return;
      }
      const nextReachability = nextWorkspace.worker?.reachability ?? "offline";
      setCheckStatus(
        `Connection checked. Worker is ${nextReachability}. Last heartbeat ${formatWhen(nextWorkspace.worker?.lastHeartbeatAt)}.`,
      );
    } finally {
      setChecking(false);
    }
  }, [checking, reload]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload();
    }, 2500);
    const onVisible = () => {
      if (!document.hidden) void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  const worker = workspace?.worker;
  const reachability = worker?.reachability ?? "offline";
  const workerVersion = worker?.version ?? (typeof diagnostics?.worker?.version === "string" ? diagnostics.worker.version : null);
  const concurrency = credentials?.budget.maxParallelSessions;

  return (
    <section className="stack settings-stack">
      <div className="settings-section-head">
        <h2>Local worker</h2>
      </div>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {loading ? <p>Loading worker status…</p> : null}
      {loading ? null : (
        <>
          <div className="settings-card">
            <h3>Connection</h3>
            <div className="settings-row">
              <div>
                <strong>{worker?.approvedName || "Local Mac"}</strong>
                <p className="muted-copy">Last heartbeat {formatWhen(worker?.lastHeartbeatAt)}</p>
                <p className="muted-copy">
                  Reachability: <strong>{reachability}</strong>
                </p>
                <p className="muted-copy">Last heartbeat: {formatWhen(worker?.lastHeartbeatAt)}</p>
                <p className="muted-copy">Epoch: {worker?.epoch ?? "none"}</p>
              </div>
              <span className={reachabilityClass(reachability)}>{reachability}</span>
            </div>
            {reachability === "stale" ? <p>The last heartbeat is stale. Queued commands stay queued until the worker is online again.</p> : null}
            {reachability === "offline" ? <p>The worker is offline. Queued commands stay queued until a heartbeat returns.</p> : null}
          </div>
          <div className="settings-card">
            <h3>Workspace root</h3>
            <div className="settings-row">
              <div>
                <strong>{workspace?.workspace?.displayLabel || "Approved workspace"}</strong>
                <p className="muted-copy">{workspace?.workspace?.rootRef || "Root reference is published by the Mac worker."}</p>
              </div>
            </div>
            <p className="muted-copy">The workspace root is configured on the Mac. This page does not change it.</p>
          </div>
          <div className="settings-card" aria-busy={checking}>
            <h3>Worker version</h3>
            <div className="settings-row">
              <div>
                <strong>{workerVersion ?? "missing"}</strong>
                <p className="muted-copy">Provider version: {diagnostics?.providerVersion ?? "missing"}</p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void onCheckConnection()}
                disabled={checking}
                aria-busy={checking}
              >
                {checking ? <Loader2 className="spinner" aria-hidden="true" /> : null}
                {checking ? "Checking…" : "Check connection"}
              </button>
            </div>
            {checkStatus ? (
              <p className="muted-copy" role="status" aria-live="polite">
                {checkStatus}
              </p>
            ) : null}
          </div>
          <div className="settings-card">
            <h3>Execution</h3>
            <div className="settings-row">
              <div>
                <strong>Maximum concurrent sessions</strong>
                <p className="muted-copy">Independent conversations may run in parallel up to the saved budget.</p>
              </div>
              <span className="pill">{concurrency ?? "unknown"}</span>
            </div>
            <p className="muted-copy">Reconnect and sleep controls stay on the Mac. Keep the Mac awake with <code>caffeinate</code> during long runs.</p>
          </div>
          <div className="settings-card">
            <h3>Setup</h3>
            <p>Start the Mac worker with <code>pnpm worker:start</code>. Stop it with Ctrl+C. The worker only connects outbound.</p>
            <p>Enroll once with <code>pnpm worker:enroll</code>, then put the printed worker id and secret reference in the private env file.</p>
            <p className="muted-copy">Pairing uses the enrolled worker secret, not the browser password.</p>
          </div>
        </>
      )}
    </section>
  );
}
