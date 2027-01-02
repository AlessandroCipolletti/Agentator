import { useCallback, useEffect, useState } from "react";
import type { DiagnosticsData } from "@agentator/contracts";
import { fetchDiagnostics } from "../../api/client";

const CHECKS = [
  "configuration",
  "https",
  "enrollment",
  "inventory",
  "scope",
  "capabilities",
  "provider",
  "billing",
  "models",
  "migrations",
  "push",
] as const;

function checkClass(value: string | undefined): string {
  if (value === "ok" || value === "healthy" || value === "ready") return "pill ok";
  if (value === "missing" || value === "failed" || value === "unreachable") return "pill err";
  return "pill warn";
}

export function DiagnosticSummary() {
  const [diagnostics, setDiagnostics] = useState<DiagnosticsData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setDiagnostics(await fetchDiagnostics());
      setError(null);
    } catch {
      setError("Diagnostics are unavailable.");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (!diagnostics) {
    return (
      <section className="stack settings-stack">
        <h2>Diagnostic summary</h2>
        {error ? <p role="alert">{error}</p> : <p>Loading diagnostics…</p>}
      </section>
    );
  }

  return (
    <section className="stack settings-stack">
      <div className="settings-section-head">
        <h2>Diagnostic summary</h2>
        <button type="button" onClick={() => void reload()}>
          Refresh diagnostics
        </button>
      </div>
      <div className="settings-card">
        <h3>Diagnostics</h3>
        <p>
          Status: <strong>{diagnostics.status}</strong>
          {diagnostics.failed.length > 0 ? `; missing ${diagnostics.failed.join(", ")}` : ""}
        </p>
        <ul className="settings-list">
          {CHECKS.map((name) => (
            <li key={name} className="settings-row">
              <span>{name}</span>
              <span className={checkClass(diagnostics.checks[name])}>{diagnostics.checks[name] ?? "missing"}</span>
            </li>
          ))}
        </ul>
        <div className="settings-row">
          <div>
            <strong>PHP relay</strong>
            <p className="muted-copy">HTTPS detected: {diagnostics.https ? "yes" : "no"}</p>
          </div>
          <span className={checkClass(diagnostics.checks.configuration)}>{diagnostics.status}</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Local worker</strong>
            <p className="muted-copy">Worker version: {typeof diagnostics.worker?.version === "string" ? diagnostics.worker.version : "missing"}</p>
          </div>
          <span className={checkClass(diagnostics.checks.enrollment)}>{diagnostics.checks.enrollment ?? "missing"}</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Agent adapter</strong>
            <p className="muted-copy">Provider version: {diagnostics.providerVersion ?? "missing"}</p>
          </div>
          <span className={checkClass(diagnostics.checks.provider)}>{diagnostics.checks.provider ?? "missing"}</span>
        </div>
        <p>HTTPS detected: {diagnostics.https ? "yes" : "no"}</p>
        <p>Migration: {diagnostics.migration ?? "missing"}</p>
        <p>Provider version: {diagnostics.providerVersion ?? "missing"}</p>
        <p>Worker version: {typeof diagnostics.worker?.version === "string" ? diagnostics.worker.version : "missing"}</p>
        <p>Inventory revision: {typeof diagnostics.inventory?.revision === "number" ? diagnostics.inventory.revision : "missing"}</p>
        <p>Scope root: {typeof diagnostics.inventory?.rootRef === "string" ? diagnostics.inventory.rootRef : "missing"}</p>
        <p>Models: {diagnostics.models.length > 0 ? diagnostics.models.join(", ") : "none"}</p>
        <p>API keys: {diagnostics.billing.filter((item) => item.method === "user_api_key").length}</p>
        <p>Push configured: {diagnostics.push.vapidConfigured ? "yes" : "no"}. Phone delivery is not claimed.</p>
      </div>
    </section>
  );
}
