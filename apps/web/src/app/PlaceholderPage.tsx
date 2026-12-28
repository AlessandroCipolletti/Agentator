import { useHealth } from "./HealthStatus";

export function PlaceholderPage({ title, summary }: { title: string; summary: string }) {
  const { loading, health, error, reload } = useHealth();

  if (loading) {
    return (
      <section className="error-page" aria-busy="true" aria-live="polite">
        <div className="error-card">
          <h1>{title}</h1>
          <p>Loading {title.toLowerCase()}…</p>
        </div>
      </section>
    );
  }

  return (
    <section className="error-page">
      <div className="error-card">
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
        {health ? (
          <p>
            API health: {health.status}; database {health.database}; config {health.config}
          </p>
        ) : null}
      </div>
    </section>
  );
}
