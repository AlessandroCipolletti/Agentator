import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { resolveInsideRoot } from "../security/paths.js";
import { MAX_DISCOVERY_BYTES } from "../workspace/discover.js";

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

export function validateAttachmentRefs(
  workspaceRoot: string,
  refs: AttachmentRef[],
  roots: AttachmentScopeRoot[] = [],
  policy: "fail" | "ask" | "reread" = "fail",
): string | null {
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
  const name = basename(ref.relativePath);
  if (isSecretAttachment(name)) {
    throw new Error("attachment_secret");
  }
  if (!supportedAttachmentFormat(name)) {
    throw new Error("unsupported_format");
  }
  let absolute: string;
  let stats;
  try {
    absolute = resolveInsideRoot(workspaceRoot, ref.relativePath);
    stats = statSync(absolute);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") {
      throw new Error("attachment_missing");
    }
    throw error instanceof Error && /outside|traversal|symlink|escaped/i.test(error.message) ? error : new Error("attachment_missing");
  }
  if (!stats.isFile() || stats.size <= 0) {
    throw new Error("attachment_missing");
  }
  if (stats.size > MAX_DISCOVERY_BYTES) {
    throw new Error("file_too_large");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error("file_unowned");
  }
  if (policy !== "reread" && typeof ref.size === "number" && stats.size !== ref.size) {
    throw new Error("attachment_mismatch");
  }
  if (policy !== "reread" && typeof ref.contentHash === "string" && ref.contentHash !== "") {
    const hash = createHash("sha256").update(readFileSync(absolute)).digest("hex");
    const expected = ref.contentHash.startsWith("sha256:") ? ref.contentHash.slice(7) : ref.contentHash;
    if (hash !== expected) {
      throw new Error("attachment_mismatch");
    }
  }
  return ref.relativePath;
}

export function currentAttachmentMeta(
  workspaceRoot: string,
  relativePath: string,
): { relativePath: string; contentHash: string; size: number } {
  const absolute = resolveInsideRoot(workspaceRoot, relativePath);
  const stats = statSync(absolute);
  const hash = createHash("sha256").update(readFileSync(absolute)).digest("hex");
  return {
    relativePath,
    contentHash: `sha256:${hash}`,
    size: stats.size,
  };
}

export function attachmentPolicyFromPayload(payload: Record<string, unknown>): "fail" | "ask" | "reread" {
  return payload.attachmentChangePolicy === "ask" || payload.attachmentChangePolicy === "reread"
    ? payload.attachmentChangePolicy
    : "fail";
}

function isSecretAttachment(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || lower.endsWith(".pem") || lower.endsWith(".key") || /(^|[._-])(secret|secrets|password|credential|credentials|token|id_rsa|api[_-]?key)([._-]|$)/i.test(lower);
}

function supportedAttachmentFormat(name: string): boolean {
  return name.endsWith(".plan.md") || name.endsWith(".md") || name.endsWith(".json") || name.endsWith(".txt");
}
