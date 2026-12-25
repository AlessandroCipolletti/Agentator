import { NavLink, useLocation } from "react-router-dom";
import { useEffect, useState, type ReactNode } from "react";
import { PLACEHOLDER_ROUTES } from "./routes";
import { useAuth } from "../features/auth";

export function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { authenticated } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const main = document.getElementById("main");
    main?.focus();
    const route = PLACEHOLDER_ROUTES.find((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`));
    document.title = route ? `${route.label} · Agentator` : "Agentator";
    setMenuOpen(false);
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
          <>
            <button className="nav-toggle" type="button" aria-expanded={menuOpen} aria-controls="primary-nav" onClick={() => setMenuOpen((open) => !open)}>
              Menu
            </button>
            <nav id="primary-nav" className={menuOpen ? "nav open" : "nav"} aria-label="Primary">
              {routes.map((route) => (
                <NavLink key={route.path} to={route.path} className="nav-link">
                  {route.label}
                </NavLink>
              ))}
            </nav>
          </>
        ) : null}
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
