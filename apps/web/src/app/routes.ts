export const PLACEHOLDER_ROUTES = [
  {
    path: "/login",
    label: "Login",
    summary: "Password login for the single owner.",
  },
  {
    path: "/workspace",
    label: "Workspace",
    summary: "Folder inventory, worker status, projects, and global sessions.",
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
    summary: "Workflow definitions are stored by the API. The editor arrives in Step 16. This screen does not seed any workflow.",
  },
  {
    path: "/settings",
    label: "Settings",
    summary: "Manage this browser session, trusted devices, and worker setup.",
  },
] as const;
