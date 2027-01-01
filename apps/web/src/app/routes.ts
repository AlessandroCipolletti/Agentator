export const PLACEHOLDER_ROUTES = [
  {
    path: "/login",
    label: "Login",
    summary: "Password login for the single owner.",
  },
  {
    path: "/workspace",
    label: "Workspace",
    summary: "Workspace definition and the folders it contains.",
  },
  {
    path: "/sessions",
    label: "Agent Sessions",
    summary: "Create and open agent sessions, with a chronological session list.",
  },
  {
    path: "/project",
    label: "Project",
    summary: "Select roots, set permissions, and manage project sessions.",
  },
  {
    path: "/conversation",
    label: "Conversation",
    summary: "Minimal transcript, queue, and composer for a frozen session.",
  },
  {
    path: "/inbox",
    label: "Inbox",
    summary: "Pending questions, permissions, blocked runs, and unread completions.",
  },
  {
    path: "/workflows",
    label: "Workflows",
    summary: "Create and edit workflow definitions. Custom composer modes come from this list only.",
  },
  {
    path: "/settings",
    label: "Settings",
    summary: "Manage this browser session, trusted devices, and worker setup.",
  },
] as const;
