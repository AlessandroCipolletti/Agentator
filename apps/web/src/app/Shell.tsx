import { NavLink, useLocation } from "react-router-dom";
import { useEffect, type ReactNode } from "react";
import { PLACEHOLDER_ROUTES } from "./routes";

export function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();

  useEffect(() => {
    const main = document.getElementById("main");
    main?.focus();
    const route = PLACEHOLDER_ROUTES.find((item) => item.path === location.pathname);
    document.title = route ? `${route.label} · Agentator` : "Agentator";
  }, [location.pathname]);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <p className="brand">Agentator</p>
        <p className="brand-note">Local orchestrator shell. Product features arrive in later steps.</p>
      </header>
      <div className="layout">
        <nav className="nav" aria-label="Primary">
          {PLACEHOLDER_ROUTES.map((route) => (
            <NavLink key={route.path} to={route.path} className="nav-link">
              {route.label}
            </NavLink>
          ))}
        </nav>
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
