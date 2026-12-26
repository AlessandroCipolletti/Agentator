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

export function validateAttachmentRefs(workspaceRoot: string, refs: AttachmentRef[]): string | null {
  if (refs.length === 0) {
    return null;
  }
  if (refs.length > 1) {
    throw new Error("attachment_unsupported");
  }
  const ref = refs[0];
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
