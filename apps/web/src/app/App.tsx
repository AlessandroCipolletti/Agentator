import { Navigate, Route, Routes } from "react-router-dom";
import { Shell } from "./Shell";
import { PlaceholderPage } from "./PlaceholderPage";
import { ErrorPage } from "./ErrorPage";
import { ErrorBoundary } from "./ErrorBoundary";
import { HealthProvider } from "./HealthStatus";
import { PLACEHOLDER_ROUTES } from "./routes";

export function App() {
  return (
    <ErrorBoundary>
      <HealthProvider>
        <Shell>
          <Routes>
            <Route path="/" element={<Navigate to="/workspace" replace />} />
            {PLACEHOLDER_ROUTES.map((route) => (
              <Route
                key={route.path}
                path={route.path}
                element={<PlaceholderPage title={route.label} summary={route.summary} />}
              />
            ))}
            <Route path="*" element={<ErrorPage />} />
          </Routes>
        </Shell>
      </HealthProvider>
    </ErrorBoundary>
  );
}
