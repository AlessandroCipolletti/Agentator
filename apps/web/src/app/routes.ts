export const PLACEHOLDER_ROUTES = [
  {
    path: "/login",
    label: "Login",
    summary: "Password login arrives in Step 05. This screen does not authenticate or store a session.",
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
    summary: "Settings arrive later. This screen only reports API health for the local control plane.",
  },
] as const;
