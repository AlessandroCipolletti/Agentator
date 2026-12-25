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
    summary: "The interaction inbox arrives later. This screen does not show pending questions or permissions.",
  },
  {
    path: "/workflows",
    label: "Workflows",
    summary: "The workflow builder arrives later. This screen does not load or seed any workflow definitions.",
  },
  {
    path: "/settings",
    label: "Settings",
    summary: "Manage this browser session, trusted devices, and worker setup.",
  },
] as const;
