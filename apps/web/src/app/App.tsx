import { Navigate, Route, Routes } from "react-router-dom";
import { Shell } from "./Shell";
import { PlaceholderPage } from "./PlaceholderPage";
import { ErrorPage } from "./ErrorPage";
import { ErrorBoundary } from "./ErrorBoundary";
import { HealthProvider } from "./HealthStatus";
import { PLACEHOLDER_ROUTES } from "./routes";
import { AuthProvider, LoginPage, useAuth } from "../features/auth";
import type { ReactNode } from "react";

function RequireAuth({ children }: { children: ReactNode }) {
  const { loading, authenticated } = useAuth();
  if (loading) {
    return (
      <section aria-busy="true" aria-live="polite">
        <h1>Agentator</h1>
        <p>Checking session…</p>
      </section>
    );
  }
  if (!authenticated) {
    return <Navigate to="/login" replace />;
  }
  return children;
}

export function App() {
  return (
    <ErrorBoundary>
      <HealthProvider>
        <AuthProvider>
          <Shell>
            <Routes>
              <Route path="/" element={<Navigate to="/workspace" replace />} />
              <Route path="/login" element={<LoginPage />} />
              {PLACEHOLDER_ROUTES.filter((route) => route.path !== "/login").map((route) => (
                <Route
                  key={route.path}
                  path={route.path}
                  element={
                    <RequireAuth>
                      <PlaceholderPage title={route.label} summary={route.summary} />
                    </RequireAuth>
                  }
                />
              ))}
              <Route
                path="*"
                element={
                  <RequireAuth>
                    <ErrorPage />
                  </RequireAuth>
                }
              />
            </Routes>
          </Shell>
        </AuthProvider>
      </HealthProvider>
    </ErrorBoundary>
  );
}
