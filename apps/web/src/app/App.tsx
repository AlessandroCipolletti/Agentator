import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Shell } from "./Shell";
import { ErrorPage } from "./ErrorPage";
import { ErrorBoundary } from "./ErrorBoundary";
import { HealthProvider } from "./HealthStatus";
import { AuthProvider, LoginPage, useAuth } from "../features/auth";
import { WorkspacePage } from "../features/workspace";
import { ProjectPage } from "../features/projects";
import { AgentSessionsPage } from "../features/sessions";
import { InboxPage } from "../features/inbox";
import { WorkflowEditorPage, WorkflowHistoryPage, WorkflowPreviewPage, WorkflowRunDetailsPage, WorkflowsPage } from "../features/workflows";
import { SettingsPage } from "../features/settings";
import type { ReactNode } from "react";

function ConversationRedirect() {
  const { sessionId } = useParams();
  const location = useLocation();
  const target = sessionId ? `/sessions/${sessionId}${location.search}` : `/sessions${location.search}`;
  return <Navigate to={target} replace />;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { loading, authenticated } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <section className="error-page" aria-busy="true" aria-live="polite">
        <div className="error-card">
          <h1>Agentator</h1>
          <p>Checking session…</p>
        </div>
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
                path="/sessions"
                element={
                  <RequireAuth>
                    <AgentSessionsPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/sessions/:sessionId"
                element={
                  <RequireAuth>
                    <AgentSessionsPage />
                  </RequireAuth>
                }
              />
              <Route
                path="/conversation"
                element={
                  <RequireAuth>
                    <ConversationRedirect />
                  </RequireAuth>
                }
              />
              <Route
                path="/conversation/:sessionId"
                element={
                  <RequireAuth>
                    <ConversationRedirect />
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
              <Route
                path="/settings"
                element={
                  <RequireAuth>
                    <Navigate to="/settings/worker" replace />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/worker"
                element={
                  <RequireAuth>
                    <SettingsPage section="worker" />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/credentials"
                element={
                  <RequireAuth>
                    <SettingsPage section="credentials" />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/notifications"
                element={
                  <RequireAuth>
                    <SettingsPage section="notifications" />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/security"
                element={
                  <RequireAuth>
                    <SettingsPage section="security" />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/storage"
                element={
                  <RequireAuth>
                    <SettingsPage section="storage" />
                  </RequireAuth>
                }
              />
              <Route
                path="/settings/*"
                element={
                  <RequireAuth>
                    <SettingsPage section="missing" />
                  </RequireAuth>
                }
              />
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
