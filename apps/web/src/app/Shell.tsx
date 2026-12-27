import { NavLink, useLocation } from "react-router-dom";
import { useEffect, useState, type ReactNode } from "react";
import { Bell, FolderKanban, Inbox, Laptop, LayoutGrid, Settings, Workflow } from "lucide-react";
import { PLACEHOLDER_ROUTES } from "./routes";
import { useAuth } from "../features/auth";
import { fetchInbox, fetchWorkspace } from "../api/client";

const PRIMARY_NAV = [
  { path: "/workspace", label: "Workspace", icon: LayoutGrid },
  { path: "/inbox", label: "Inbox", icon: Inbox },
  { path: "/workflows", label: "Workflows", icon: Workflow },
  { path: "/settings", label: "Settings", icon: Settings },
] as const;

function breadcrumbFor(pathname: string): string {
  if (pathname.startsWith("/project")) return "Workspace / Project";
  if (pathname.startsWith("/conversation")) return "Conversation";
  const route = PLACEHOLDER_ROUTES.find((item) => pathname === item.path || pathname.startsWith(`${item.path}/`));
  return route?.label ?? "Agentator";
}

function macLabel(reachability: string): string {
  if (reachability === "online") return "Mac connected";
  if (reachability === "stale") return "Mac stale";
  return "Mac offline";
}

function workerLabel(reachability: string): string {
  if (reachability === "online") return "Worker online";
  if (reachability === "stale") return "Worker stale";
  return "Worker offline";
}

function inboxBadgeCount(items: { unread: boolean; kind: string }[]): number {
  return items.filter((item) => item.unread || ["question", "permission", "plan_review", "workflow_approval", "blocked", "failed"].includes(item.kind)).length;
}

export function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { authenticated } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [reachability, setReachability] = useState("offline");
  const [workerName, setWorkerName] = useState("Local Mac");
  const [inboxCount, setInboxCount] = useState(0);
  const loginRoute = location.pathname === "/login" || !authenticated;

  useEffect(() => {
    const main = document.getElementById("main");
    main?.focus();
    const route = PLACEHOLDER_ROUTES.find((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`));
    document.title = route ? `${route.label} · Agentator` : "Agentator";
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!authenticated) {
      setReachability("offline");
      setInboxCount(0);
      return;
    }
    let cancelled = false;
    async function loadChrome() {
      try {
        const [workspace, inbox] = await Promise.all([fetchWorkspace(), fetchInbox()]);
        if (cancelled) return;
        setReachability(workspace.worker?.reachability ?? "offline");
        setWorkerName(workspace.worker?.approvedName || "Local Mac");
        setInboxCount(inboxBadgeCount(inbox));
      } catch {
        if (!cancelled) {
          setReachability("offline");
        }
      }
    }
    void loadChrome();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadChrome();
    }, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [authenticated, location.pathname]);

  if (loginRoute) {
    return (
      <div className="shell shell-login">
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    );
  }

  return (
    <div className="shell shell-app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <button className="nav-toggle" type="button" aria-expanded={menuOpen} aria-controls="primary-nav" onClick={() => setMenuOpen((open) => !open)}>
        Menu
      </button>
      <aside id="primary-nav" className={menuOpen ? "sidebar open" : "sidebar"}>
        <NavLink to="/workspace" className="brand">
          <span className="brand-mark" aria-hidden="true">
            <FolderKanban />
          </span>
          Agentator
        </NavLink>
        <nav className="nav" aria-label="Primary">
          {PRIMARY_NAV.map((route) => {
            const Icon = route.icon;
            return (
              <NavLink key={route.path} to={route.path} className="nav-link">
                <Icon aria-hidden="true" />
                {route.label}
                {route.path === "/inbox" && inboxCount > 0 ? <span className="nav-badge">{inboxCount}</span> : null}
              </NavLink>
            );
          })}
        </nav>
        <div className="sidebar-section">
          <p className="sidebar-label">Projects</p>
          <p className="sidebar-placeholder">Projects will appear here.</p>
        </div>
        <div className="sidebar-section">
          <p className="sidebar-label">Workspace sessions</p>
          <p className="sidebar-placeholder">Workspace sessions will appear here.</p>
        </div>
        <div className="sidebar-worker">
          <span className="sidebar-worker-icon" aria-hidden="true">
            <Laptop />
          </span>
          <div>
            <strong>{workerName}</strong>
            <span>
              <span className={`status-dot ${reachability}`} aria-hidden="true" />
              {workerLabel(reachability)}
            </span>
          </div>
        </div>
      </aside>
      <div className="app-frame">
        <header className="app-header">
          <p className="breadcrumb">{breadcrumbFor(location.pathname)}</p>
          <div className="header-actions">
            <span className="mac-chip">
              <span className={`status-dot ${reachability}`} aria-hidden="true" />
              {macLabel(reachability)}
            </span>
            <NavLink to="/inbox" className="icon-button" aria-label={inboxCount > 0 ? `Inbox, ${inboxCount} pending` : "Inbox"}>
              <Bell aria-hidden="true" />
            </NavLink>
          </div>
        </header>
        <main id="main" className="main" tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
