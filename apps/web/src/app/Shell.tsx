import { Link, NavLink, useLocation } from "react-router-dom";
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Bell, FolderKanban, Inbox, Laptop, LayoutGrid, MessageSquare, Plus, Settings, Workflow } from "lucide-react";
import { PLACEHOLDER_ROUTES } from "./routes";
import { useAuth } from "../features/auth";
import { fetchConversation, fetchInbox, fetchProject, fetchWorkflow, fetchWorkspace } from "../api/client";
import { SidebarTree } from "./SidebarTree";
import { scrollAppPageToTop } from "./navigationScroll";

const PRIMARY_NAV = [
  { path: "/workspace", label: "Workspace", icon: LayoutGrid },
  { path: "/sessions", label: "Agent Sessions", icon: MessageSquare },
  { path: "/inbox", label: "Inbox", icon: Inbox },
  { path: "/workflows", label: "Workflows", icon: Workflow },
  { path: "/settings", label: "Settings", icon: Settings },
] as const;

function breadcrumbFor(pathname: string, search: string): string {
  if (pathname === "/project") return "Workspace / New project";
  if (pathname.startsWith("/project") && search.includes("view=scope")) return "Projects / Edit scope";
  if (pathname.startsWith("/project")) return "Projects / Project";
  if (pathname === "/sessions" || pathname === "/conversation") {
    return search.includes("projectId=") ? "Agent Sessions / New project session" : "Agent Sessions / New session";
  }
  if (pathname.startsWith("/sessions") || pathname.startsWith("/conversation")) return "Agent Sessions";
  if (/^\/workflows\/[^/]+\/preview$/.test(pathname)) return "Workflows / Preview";
  if (/^\/workflows\/[^/]+\/history(\/|$)/.test(pathname)) return "Workflows / History";
  if (/^\/workflows\/[^/]+\/runs\//.test(pathname)) return "Workflows / Run details";
  if (/^\/workflows\/[^/]+$/.test(pathname)) return "Workflows / Editor";
  if (pathname === "/settings" || pathname === "/settings/worker") return "Settings / Local worker";
  if (pathname === "/settings/credentials") return "Settings / Credentials & budgets";
  if (pathname === "/settings/notifications") return "Settings / Notifications";
  if (pathname === "/settings/security") return "Settings / Security";
  if (pathname === "/settings/storage") return "Settings / Storage & diagnostics";
  if (pathname.startsWith("/settings/")) return "Settings";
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

function isPrimaryRouteActive(pathname: string, routePath: string): boolean {
  if (routePath === "/settings") {
    return pathname === "/settings" || pathname.startsWith("/settings/");
  }
  if (routePath === "/sessions") {
    return pathname === "/sessions" || pathname.startsWith("/sessions/") || pathname === "/conversation" || pathname.startsWith("/conversation/");
  }
  return pathname === routePath;
}

export function Shell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { authenticated } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [reachability, setReachability] = useState("offline");
  const [workerName, setWorkerName] = useState("Local Mac");
  const [inboxCount, setInboxCount] = useState(0);
  const [crumb, setCrumb] = useState(() => breadcrumbFor(location.pathname, location.search));
  const loginRoute = location.pathname === "/login" || !authenticated;

  useLayoutEffect(() => {
    scrollAppPageToTop();
  }, [location.pathname]);

  useEffect(() => {
    const main = document.getElementById("main");
    main?.focus({ preventScroll: true });
    const route = PLACEHOLDER_ROUTES.find((item) => location.pathname === item.path || location.pathname.startsWith(`${item.path}/`));
    document.title = location.pathname.startsWith("/settings")
      ? `${breadcrumbFor(location.pathname, location.search)} · Agentator`
      : route
        ? `${route.label} · Agentator`
        : "Agentator";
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
    const onVisible = () => {
      if (!document.hidden) void loadChrome();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [authenticated, location.pathname]);

  useEffect(() => {
    const fallback = breadcrumbFor(location.pathname, location.search);
    setCrumb(fallback);
    if (!authenticated) return;
    let cancelled = false;
    async function loadCrumb() {
      try {
        const projectMatch = location.pathname.match(/^\/project\/([^/]+)/);
        if (projectMatch?.[1]) {
          const project = await fetchProject(projectMatch[1]);
          if (cancelled) return;
          setCrumb(location.search.includes("view=scope") ? `${project.name} / Edit scope` : `Projects / ${project.name}`);
          document.title = `${project.name} · Agentator`;
          return;
        }
        if (location.pathname === "/sessions" || location.pathname === "/conversation") {
          const projectId = new URLSearchParams(location.search).get("projectId");
          if (projectId) {
            const project = await fetchProject(projectId);
            if (!cancelled) setCrumb(`Agent Sessions / ${project.name} / New session`);
          }
          return;
        }
        const workflowMatch = location.pathname.match(/^\/workflows\/([^/]+)(?:\/(preview|history|runs)(?:\/([^/]+))?)?$/);
        if (workflowMatch?.[1]) {
          const workflow = await fetchWorkflow(workflowMatch[1]);
          if (cancelled) return;
          const section = workflowMatch[2];
          const suffix = section === "preview" ? "Preview" : section === "history" ? "History" : section === "runs" ? "Run details" : "Editor";
          setCrumb(`Workflows / ${workflow.name} / ${suffix}`);
          document.title = `${workflow.name} · ${suffix} · Agentator`;
          return;
        }
        const sessionMatch = location.pathname.match(/^\/(?:sessions|conversation)\/([^/]+)/);
        if (sessionMatch?.[1]) {
          const session = await fetchConversation(sessionMatch[1]);
          if (cancelled) return;
          if (session.projectId) {
            const project = await fetchProject(session.projectId);
            if (!cancelled) {
              setCrumb(`Agent Sessions / ${project.name} / ${session.title}`);
              document.title = `${session.title} · Agentator`;
            }
            return;
          }
          setCrumb(`Agent Sessions / ${session.title}`);
          document.title = `${session.title} · Agentator`;
        }
      } catch {
        if (!cancelled) setCrumb(fallback);
      }
    }
    void loadCrumb();
    return () => {
      cancelled = true;
    };
  }, [authenticated, location.pathname, location.search]);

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
              <NavLink
                key={route.path}
                to={route.path}
                className={() => (isPrimaryRouteActive(location.pathname, route.path) ? "nav-link active" : "nav-link")}
                onClick={() => {
                  if (isPrimaryRouteActive(location.pathname, route.path)) {
                    scrollAppPageToTop();
                  }
                }}
              >
                <Icon aria-hidden="true" />
                {route.label}
                {route.path === "/inbox" && inboxCount > 0 ? <span className="nav-badge">{inboxCount}</span> : null}
              </NavLink>
            );
          })}
        </nav>
        <SidebarTree />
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
          <p className="breadcrumb">{crumb}</p>
          <div className="header-actions">
            {location.pathname === "/workspace" ? (
              <Link to="/project" className="btn-primary header-cta">
                <Plus aria-hidden="true" />
                New project
              </Link>
            ) : null}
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
