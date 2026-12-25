import { resolveInsideRoot } from "../security/paths.js";
import type { WorkerJournal } from "../journal/sqlite.js";

const APPROVED_HOSTS = new Set(["github.com", "gitlab.com", "example.invalid"]);

export type WorkspaceCommandPayload = {
  destination: string;
  url?: string;
};

export function validateWorkspaceCommand(type: string, payload: Record<string, unknown>): WorkspaceCommandPayload {
  if (payload.scopeKind === "project" || typeof payload.projectId === "string") {
    throw new Error("project_scope_forbidden");
  }
  if (type === "workspace.create_folder") {
    return { destination: safeDestination(payload.destination) };
  }
  if (type === "workspace.clone_repo") {
    return {
      destination: safeDestination(payload.destination),
      url: safeCloneUrl(payload.url),
    };
  }
  throw new Error("unauthorized_command");
}

export function safeDestination(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid_destination");
  const destination = value.trim();
  if (!destination || destination.length > 191 || destination.startsWith("/") || destination.includes("\\") || destination.includes("\0")) {
    throw new Error("invalid_destination");
  }
  if (/[;&|`$<>]/.test(destination)) throw new Error("invalid_destination");
  for (const part of destination.split("/")) {
    if (!part || part === "." || part === ".." || part.startsWith(".")) throw new Error("invalid_destination");
  }
  return destination;
}

export function safeCloneUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid_url");
  const url = value.trim();
  if (!url || url.length > 300 || /[\s;&|`$<>]/.test(url)) throw new Error("invalid_url");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("invalid_url");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("invalid_url");
  if (!APPROVED_HOSTS.has(parsed.hostname.toLowerCase())) throw new Error("unapproved_host");
  return `https://${parsed.hostname.toLowerCase()}${parsed.pathname}`;
}

export function revalidateFolder(workspaceRoot: string, relativePath: string, mappedCanonical: string | null): string {
  if (!mappedCanonical) throw new Error("broken_scope");
  const current = resolveInsideRoot(workspaceRoot, relativePath);
  if (current !== mappedCanonical) throw new Error("broken_scope");
  return current;
}

export function revalidateScope(
  workspaceRoot: string,
  journal: WorkerJournal,
  roots: Array<{ folderId: string; relativePath: string; stableRootId?: string }>,
): string[] {
  const mappings = journal.listMappings();
  return roots.map((root) => {
    const mapped = root.stableRootId
      ? mappings.find((item) => item.stableId === root.stableRootId)
      : mappings.find((item) => item.relativePath === root.relativePath);
    if (mapped && mapped.relativePath !== root.relativePath) {
      throw new Error("broken_scope");
    }
    return revalidateFolder(workspaceRoot, root.relativePath, mapped?.canonicalPath ?? null);
  });
}
