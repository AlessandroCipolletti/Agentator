import { Link } from "react-router-dom";

export function ErrorPage() {
  return (
    <section className="error-page" role="alert">
      <div className="error-card">
        <h1>Page not found</h1>
        <p>The requested route is not part of this shell.</p>
        <p>
          <Link className="btn-primary" to="/workspace">
            Return to Workspace
          </Link>
        </p>
      </div>
    </section>
  );
}

export function CrashPage({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="error-page" role="alert">
      <div className="error-card">
        <h1>Something went wrong</h1>
        <p>The shell could not render this screen.</p>
        <p>
          <button type="button" className="btn-primary" onClick={onRetry}>
            Try again
          </button>
        </p>
      </div>
    </section>
  );
}
