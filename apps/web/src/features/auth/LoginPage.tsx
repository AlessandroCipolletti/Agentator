import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { ArrowRight, FolderKanban, Lock } from "lucide-react";
import { safeReturnPath } from "../push";
import { useAuth } from "./AuthProvider";

export function LoginPage() {
  const { authenticated, loading, error, login } = useAuth();
  const [search] = useSearchParams();
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const next = safeReturnPath(search.get("next"));

  if (loading) {
    return (
      <section className="login-page" aria-busy="true" aria-live="polite">
        <div className="login-box">
          <p className="brand">
            <span className="brand-mark" aria-hidden="true">
              <FolderKanban />
            </span>
            Agentator
          </p>
          <h1>Welcome back</h1>
          <p>Checking session…</p>
        </div>
      </section>
    );
  }

  if (authenticated) {
    return <Navigate to={next} replace />;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    await login(password);
    setPassword("");
    setSubmitting(false);
  }

  return (
    <section className="login-page">
      <div className="login-box">
        <p className="brand">
          <span className="brand-mark" aria-hidden="true">
            <FolderKanban />
          </span>
          Agentator
        </p>
        <h1>Welcome back</h1>
        <p>Enter your access password to continue.</p>
        <form className="login-card" onSubmit={onSubmit}>
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
          />
          <p className="login-remember">
            <span className="login-check" aria-hidden="true" />
            Remember this device for 14 days
          </p>
          {error ? (
            <div className="banner banner-error" role="alert" id="login-error">
              <p>{error}</p>
            </div>
          ) : null}
          <button type="submit" disabled={submitting}>
            {submitting ? "Signing in…" : "Unlock workspace"}
            {submitting ? null : <ArrowRight aria-hidden="true" />}
          </button>
        </form>
      </div>
      <p className="login-footer">
        <Lock size={14} aria-hidden="true" />
        Private workspace · Secure connection
      </p>
    </section>
  );
}
