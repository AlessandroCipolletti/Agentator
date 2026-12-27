import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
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
      <section aria-busy="true" aria-live="polite">
        <h1>Login</h1>
        <p>Checking session…</p>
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
    <section className="stack login-stack">
      <h1>Login</h1>
      <p>Enter the owner password for this private control plane.</p>
      <form className="stack" onSubmit={onSubmit}>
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
        {error ? (
          <div className="banner banner-error" role="alert" id="login-error">
            <p>{error}</p>
          </div>
        ) : null}
        <button type="submit" disabled={submitting}>
          {submitting ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </section>
  );
}
