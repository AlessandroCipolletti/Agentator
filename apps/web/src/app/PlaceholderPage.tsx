import { useHealth } from "./HealthStatus";
import { NotificationsPanel } from "../features/push";
import { CredentialsPanel, DevicesPanel, DiagnosticSummary, StorageLimitsPanel, WorkerStatusPanel } from "../features/settings";

export function PlaceholderPage({ title, summary }: { title: string; summary: string }) {
  const { loading, health, error, reload } = useHealth();

  if (loading) {
    return (
      <section aria-busy="true" aria-live="polite">
        <h1>{title}</h1>
        <p>Loading {title.toLowerCase()}…</p>
      </section>
    );
  }

  return (
    <section>
      <h1>{title}</h1>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
          <button type="button" onClick={reload}>
            Retry health check
          </button>
        </div>
      ) : null}
      <p>{summary}</p>
      {title === "Settings" && health ? (
        <p>
          API health: {health.status}; database {health.database}; config {health.config}
        </p>
      ) : null}
      {title === "Settings" ? <DiagnosticSummary /> : null}
      {title === "Settings" ? <WorkerStatusPanel /> : null}
      {title === "Settings" ? <CredentialsPanel /> : null}
      {title === "Settings" ? <NotificationsPanel /> : null}
      {title === "Settings" ? <StorageLimitsPanel /> : null}
      {title === "Settings" ? <DevicesPanel /> : null}
    </section>
  );
}
