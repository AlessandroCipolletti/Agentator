import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolveInsideRoot } from "../security/paths.js";

export type AttachmentRef = {
  rootId?: string;
  relativePath: string;
  basename?: string;
  contentHash?: string;
  size?: number;
};

export type AttachmentScopeRoot = {
  folderId: string;
  relativePath: string;
};

export function rootsFromPayload(payload: Record<string, unknown>): AttachmentScopeRoot[] {
  const scope = payload.scope;
  if (!scope || typeof scope !== "object") {
    return [];
  }
  const roots = (scope as Record<string, unknown>).roots;
  if (!Array.isArray(roots)) {
    return [];
  }
  const parsed: AttachmentScopeRoot[] = [];
  for (const item of roots) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const root = item as Record<string, unknown>;
    if (typeof root.folderId !== "string" || root.folderId === "" || typeof root.relativePath !== "string" || root.relativePath === "") {
      continue;
    }
    parsed.push({ folderId: root.folderId, relativePath: root.relativePath });
  }
  return parsed;
}

export function attachmentRefsFromPayload(payload: Record<string, unknown>): AttachmentRef[] {
  const raw = payload.attachments;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const refs: AttachmentRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      throw new Error("attachment_unresolved");
    }
    const record = item as Record<string, unknown>;
    if (typeof record.relativePath !== "string" || record.relativePath === "") {
      throw new Error("attachment_unresolved");
    }
    refs.push({
      rootId: typeof record.rootId === "string" ? record.rootId : undefined,
      relativePath: record.relativePath,
      basename: typeof record.basename === "string" ? record.basename : undefined,
      contentHash: typeof record.contentHash === "string" ? record.contentHash : undefined,
      size: typeof record.size === "number" ? record.size : undefined,
    });
  }
  return refs;
}

export function validateAttachmentRefs(workspaceRoot: string, refs: AttachmentRef[], roots: AttachmentScopeRoot[] = []): string | null {
  if (refs.length === 0) {
    return null;
  }
  if (refs.length > 1) {
    throw new Error("attachment_unsupported");
  }
  const ref = refs[0];
  if (typeof ref.rootId === "string" && ref.rootId !== "" && roots.length > 0) {
    const scoped = roots.find((item) => item.folderId === ref.rootId);
    if (!scoped) {
      throw new Error("attachment_unresolved");
    }
    const prefix = scoped.relativePath.replace(/\/+$/, "");
    if (ref.relativePath !== prefix && !ref.relativePath.startsWith(`${prefix}/`)) {
      throw new Error("attachment_unresolved");
    }
  }
  const absolute = resolveInsideRoot(workspaceRoot, ref.relativePath);
  const stats = statSync(absolute);
  if (!stats.isFile()) {
    throw new Error("attachment_unresolved");
  }
  if (typeof ref.size === "number" && stats.size !== ref.size) {
    throw new Error("attachment_mismatch");
  }
  if (typeof ref.contentHash === "string" && ref.contentHash !== "") {
    const hash = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    if (hash !== ref.contentHash) {
      throw new Error("attachment_mismatch");
    }
  }
  return ref.relativePath;
}
