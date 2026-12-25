import { NavLink, useLocation } from "react-router-dom";
import { useEffect, type ReactNode } from "react";
import { PLACEHOLDER_ROUTES } from "./routes";
import { useAuth } from "../features/auth";

export function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { authenticated } = useAuth();

  useEffect(() => {
    const main = document.getElementById("main");
    main?.focus();
    const route = PLACEHOLDER_ROUTES.find((item) => item.path === location.pathname);
    document.title = route ? `${route.label} · Agentator` : "Agentator";
  }, [location.pathname]);

  const routes = authenticated ? PLACEHOLDER_ROUTES.filter((route) => route.path !== "/login") : [];

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <p className="brand">Agentator</p>
        <p className="brand-note">Private owner control plane.</p>
      </header>
      <div className="layout">
        {authenticated ? (
          <nav className="nav" aria-label="Primary">
            {routes.map((route) => (
              <NavLink key={route.path} to={route.path} className="nav-link">
                {route.label}
              </NavLink>
            ))}
          </nav>
        ) : null}
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
