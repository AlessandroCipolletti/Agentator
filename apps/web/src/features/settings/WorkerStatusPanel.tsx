import { useCallback, useEffect, useState } from "react";
import type { WorkspaceData } from "@agentator/contracts";
import { fetchWorkspace } from "../../api/client";

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

export function WorkerStatusPanel() {
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      setWorkspace(await fetchWorkspace());
      setError(null);
    } catch {
      setError("Worker status is unavailable.");
    } finally {
      setLoading(false);
    }
  }, []);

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

  return (
    <section className="stack">
      <h2>Worker setup</h2>
      <p>Start the Mac worker with <code>pnpm worker:start</code>. Stop it with Ctrl+C. The worker only connects outbound.</p>
      <p>Enroll once with <code>pnpm worker:enroll</code>, then put the printed worker id and secret reference in the private env file.</p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {loading ? <p>Loading worker status…</p> : null}
      {loading ? null : (
        <>
          <p>
            Reachability: <strong>{reachability}</strong>
          </p>
          <p>Last heartbeat: {formatWhen(worker?.lastHeartbeatAt)}</p>
          <p>Epoch: {worker?.epoch ?? "none"}</p>
          {reachability === "stale" ? <p>The last heartbeat is stale. Queued commands stay queued until the worker is online again.</p> : null}
          {reachability === "offline" ? <p>The worker is offline. Queued commands stay queued until a heartbeat returns.</p> : null}
        </>
      )}
    </section>
  );
}
