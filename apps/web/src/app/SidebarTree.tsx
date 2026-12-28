import { NavLink, useLocation, useSearchParams } from "react-router-dom";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FolderKanban, MessageSquare, Plus } from "lucide-react";
import type { ProjectRecord, SessionRecord } from "@agentator/contracts";
import { fetchConversation, fetchProjects, fetchSessions } from "../api/client";

type ProjectSessions = Record<string, SessionRecord[]>;

export function SidebarTree() {
  const location = useLocation();
  const [search] = useSearchParams();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [workspaceSessions, setWorkspaceSessions] = useState<SessionRecord[]>([]);
  const [projectSessions, setProjectSessions] = useState<ProjectSessions>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const currentProjectId = useMemo(() => {
    const match = location.pathname.match(/^\/project\/([^/]+)/);
    return match?.[1] ?? search.get("projectId") ?? activeProjectId;
  }, [activeProjectId, location.pathname, search]);

  const currentSessionId = useMemo(() => {
    const match = location.pathname.match(/^\/conversation\/([^/]+)/);
    return match?.[1] ?? null;
  }, [location.pathname]);

  useEffect(() => {
    let cancelled = false;
    async function loadTree() {
      try {
        const [nextProjects, nextSessions] = await Promise.all([
          fetchProjects("active"),
          fetchSessions("global=true&archive=active"),
        ]);
        if (cancelled) return;
        setProjects(nextProjects);
        setWorkspaceSessions(nextSessions);
      } catch {
        // Keep the last successful sidebar tree if a refresh fails.
      }
    }
    void loadTree();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadTree();
    }, 8000);
    const onVisible = () => {
      if (!document.hidden) void loadTree();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [location.pathname]);

  useEffect(() => {
    if (!currentSessionId) {
      setActiveProjectId(null);
      return;
    }
    let cancelled = false;
    void fetchConversation(currentSessionId)
      .then((session) => {
        if (!cancelled) setActiveProjectId(session.projectId);
      })
      .catch(() => {
        if (!cancelled) setActiveProjectId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentSessionId]);

  useEffect(() => {
    if (!currentProjectId) return;
    setExpanded((current) => ({ ...current, [currentProjectId]: true }));
  }, [currentProjectId]);

  useEffect(() => {
    const openIds = Object.entries(expanded)
      .filter(([, open]) => open)
      .map(([id]) => id);
    if (openIds.length === 0) return;
    let cancelled = false;
    void Promise.all(
      openIds.map(async (projectId) => {
        const sessions = await fetchSessions(`projectId=${encodeURIComponent(projectId)}&archive=active`);
        return [projectId, sessions] as const;
      }),
    )
      .then((entries) => {
        if (cancelled) return;
        setProjectSessions((current) => {
          const next = { ...current };
          for (const [projectId, sessions] of entries) next[projectId] = sessions;
          return next;
        });
      })
      .catch(() => {
        // Nested sessions stay at the last successful load.
      });
    const refreshNested = () => {
      if (document.hidden || openIds.length === 0) return;
      void Promise.all(
        openIds.map(async (projectId) => {
          const sessions = await fetchSessions(`projectId=${encodeURIComponent(projectId)}&archive=active`);
          return [projectId, sessions] as const;
        }),
      )
        .then((entries) => {
          if (cancelled) return;
          setProjectSessions((current) => {
            const next = { ...current };
            for (const [projectId, sessions] of entries) next[projectId] = sessions;
            return next;
          });
        })
        .catch(() => {
          // Nested sessions stay at the last successful load.
        });
    };
    const timer = window.setInterval(refreshNested, 8000);
    document.addEventListener("visibilitychange", refreshNested);
    window.addEventListener("focus", refreshNested);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshNested);
      window.removeEventListener("focus", refreshNested);
    };
  }, [expanded, location.pathname]);

  return (
    <>
      <div className="sidebar-section">
        <div className="sidebar-section-head">
          <p className="sidebar-label">Projects</p>
          <NavLink to="/project" className="sidebar-plus" aria-label="New project">
            <Plus aria-hidden="true" />
          </NavLink>
        </div>
        {projects.length === 0 ? <p className="sidebar-placeholder">No projects yet.</p> : null}
        <ul className="sidebar-tree">
          {projects.map((project) => {
            const open = !!expanded[project.id];
            const sessions = projectSessions[project.id] ?? [];
            const projectActive = currentProjectId === project.id;
            return (
              <li key={project.id}>
                <div className={projectActive ? "sidebar-tree-row active" : "sidebar-tree-row"}>
                  <button
                    type="button"
                    className="sidebar-expand"
                    aria-expanded={open}
                    aria-label={open ? `Collapse ${project.name}` : `Expand ${project.name}`}
                    onClick={() => setExpanded((current) => ({ ...current, [project.id]: !open }))}
                  >
                    {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                  </button>
                  <NavLink to={`/project/${project.id}`} className="sidebar-tree-link">
                    <FolderKanban aria-hidden="true" />
                    <span>{project.name}</span>
                  </NavLink>
                </div>
                {open ? (
                  <ul className="sidebar-nested">
                    {sessions.map((session) => (
                      <li key={session.id}>
                        <NavLink
                          to={`/conversation/${session.id}`}
                          className={currentSessionId === session.id ? "sidebar-nested-link active" : "sidebar-nested-link"}
                        >
                          <span className={`status-dot ${session.state === "running" ? "online" : ""}`} aria-hidden="true" />
                          {session.title}
                        </NavLink>
                      </li>
                    ))}
                    <li>
                      <NavLink to={`/conversation?projectId=${project.id}`} className="sidebar-nested-link">
                        <Plus aria-hidden="true" />
                        New session
                      </NavLink>
                    </li>
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
      <div className="sidebar-section">
        <div className="sidebar-section-head">
          <p className="sidebar-label">Workspace sessions</p>
          <NavLink to="/conversation" className="sidebar-plus" aria-label="New conversation">
            <Plus aria-hidden="true" />
          </NavLink>
        </div>
        {workspaceSessions.length === 0 ? <p className="sidebar-placeholder">No workspace sessions yet.</p> : null}
        <ul className="sidebar-tree">
          {workspaceSessions.map((session) => (
            <li key={session.id}>
              <NavLink
                to={`/conversation/${session.id}`}
                className={currentSessionId === session.id ? "sidebar-tree-link active" : "sidebar-tree-link"}
              >
                <MessageSquare aria-hidden="true" />
                <span>{session.title}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
