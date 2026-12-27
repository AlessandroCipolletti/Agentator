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
      <section>
        <h2>Diagnostic summary</h2>
        {error ? <p role="alert">{error}</p> : <p>Loading diagnostics…</p>}
      </section>
    );
  }

  return (
    <section>
      <h2>Diagnostic summary</h2>
      <p>
        Status: <strong>{diagnostics.status}</strong>
        {diagnostics.failed.length > 0 ? `; missing ${diagnostics.failed.join(", ")}` : ""}
      </p>
      <ul>
        {CHECKS.map((name) => (
          <li key={name}>
            {name}: {diagnostics.checks[name] ?? "missing"}
          </li>
        ))}
      </ul>
      <p>HTTPS detected: {diagnostics.https ? "yes" : "no"}</p>
      <p>Migration: {diagnostics.migration ?? "missing"}</p>
      <p>Provider version: {diagnostics.providerVersion ?? "missing"}</p>
      <p>Worker version: {typeof diagnostics.worker?.version === "string" ? diagnostics.worker.version : "missing"}</p>
      <p>Inventory revision: {typeof diagnostics.inventory?.revision === "number" ? diagnostics.inventory.revision : "missing"}</p>
      <p>Scope root: {typeof diagnostics.inventory?.rootRef === "string" ? diagnostics.inventory.rootRef : "missing"}</p>
      <p>Models: {diagnostics.models.length > 0 ? diagnostics.models.join(", ") : "none"}</p>
      <p>Billing profiles: {diagnostics.billing.length}</p>
      <p>Push configured: {diagnostics.push.vapidConfigured ? "yes" : "no"}. Phone delivery is not claimed.</p>
      <button type="button" onClick={() => void reload()}>
        Refresh diagnostics
      </button>
    </section>
  );
}
