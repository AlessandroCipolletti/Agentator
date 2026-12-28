import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Shell } from "./Shell";
import { PlaceholderPage } from "./PlaceholderPage";
import { ErrorPage } from "./ErrorPage";
import { ErrorBoundary } from "./ErrorBoundary";
import { HealthProvider } from "./HealthStatus";
import { PLACEHOLDER_ROUTES } from "./routes";
import { AuthProvider, LoginPage, useAuth } from "../features/auth";
import { WorkspacePage } from "../features/workspace";
import { ProjectPage } from "../features/projects";
import { SessionPage } from "../features/sessions";
import { InboxPage } from "../features/inbox";
import { WorkflowEditorPage, WorkflowHistoryPage, WorkflowPreviewPage, WorkflowRunDetailsPage, WorkflowsPage } from "../features/workflows";
import type { ReactNode } from "react";

function RequireAuth({ children }: { children: ReactNode }) {
  const { loading, authenticated } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <section aria-busy="true" aria-live="polite">
        <h1>Agentator</h1>
        <p>Checking session…</p>
      </section>
    );
  }
  if (!authenticated) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/login?next=${next}`} replace />;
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
              <Route
                path="/workspace"
                element={
                  <RequireAuth>
                    <WorkspacePage />
                  </RequireAuth>
                }
              />
              <Route
                path="/project"
                element={
                  <RequireAuth>
                    <ProjectPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/project/:projectId"
                element={
                  <RequireAuth>
                    <ProjectPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/conversation"
                element={
                  <RequireAuth>
                    <SessionPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/conversation/:sessionId"
                element={
                  <RequireAuth>
                    <SessionPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/inbox"
                element={
                  <RequireAuth>
                    <InboxPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows"
                element={
                  <RequireAuth>
                    <WorkflowsPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows/:workflowId/preview"
                element={
                  <RequireAuth>
                    <WorkflowPreviewPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows/:workflowId/history/:version"
                element={
                  <RequireAuth>
                    <WorkflowHistoryPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows/:workflowId/history"
                element={
                  <RequireAuth>
                    <WorkflowHistoryPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows/:workflowId/runs/:runId"
                element={
                  <RequireAuth>
                    <WorkflowRunDetailsPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/workflows/:workflowId"
                element={
                  <RequireAuth>
                    <WorkflowEditorPage />
                  </RequireAuth>
                }
              />
              {PLACEHOLDER_ROUTES.filter((route) => !["/login", "/workspace", "/project", "/conversation", "/inbox", "/workflows"].includes(route.path)).map((route) => (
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
