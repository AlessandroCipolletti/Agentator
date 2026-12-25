import { Link } from "react-router-dom";

export function ErrorPage() {
  return (
    <section role="alert">
      <h1>Page not found</h1>
      <p>The requested route is not part of this shell.</p>
      <p>
        <Link to="/workspace">Return to Workspace</Link>
      </p>
    </section>
  );
}

export function CrashPage({ onRetry }: { onRetry: () => void }) {
  return (
    <section role="alert">
      <h1>Something went wrong</h1>
      <p>The shell could not render this screen.</p>
      <p>
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      </p>
    </section>
  );
}
