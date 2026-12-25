export const PLACEHOLDER_ROUTES = [
  {
    path: "/login",
    label: "Login",
    summary: "Password login for the single owner.",
  },
  {
    path: "/workspace",
    label: "Workspace",
    summary: "Workspace inventory arrives later. This screen does not list folders or projects.",
  },
  {
    path: "/project",
    label: "Project",
    summary: "Project scope editing arrives later. This screen does not show roots or permissions.",
  },
  {
    path: "/conversation",
    label: "Conversation",
    summary: "Conversation transcripts arrive later. This screen does not show messages or a running turn.",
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
    summary: "Manage this browser session and trusted devices. Worker setup details arrive later.",
  },
] as const;
