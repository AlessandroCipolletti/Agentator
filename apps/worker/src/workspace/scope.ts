import { resolveInsideRoot } from "../security/paths.js";

export type ScopeAccess = "read_write" | "read_only";

export type ScopeRoot = {
  folderId: string;
  relativePath: string;
  access: ScopeAccess;
};

export type ScopeSnapshot = {
  kind: "project" | "global";
  workspaceId: string;
  primaryRootId: string;
  roots: ScopeRoot[];
};

export function parseLocationId(locationId: string): { folderId: string; insidePath: string } {
  const separator = locationId.indexOf(":");
  if (separator <= 0 || separator === locationId.length - 1) {
    throw new Error("invalid_location");
  }
  return {
    folderId: locationId.slice(0, separator),
    insidePath: locationId.slice(separator + 1),
  };
}

export function resolveScopedPath(
  workspaceRoot: string,
  snapshot: ScopeSnapshot,
  locationId: string,
  write: boolean,
): string {
  const { folderId, insidePath } = parseLocationId(locationId);
  if (snapshot.kind === "project" && (folderId === snapshot.workspaceId || insidePath === "." || insidePath === "")) {
    throw new Error("outside_scope");
  }
  const root = snapshot.roots.find((item) => item.folderId === folderId);
  if (!root) {
    throw new Error("outside_scope");
  }
  if (write && root.access !== "read_write") {
    throw new Error("read_only");
  }
  const relative =
    insidePath === root.relativePath || insidePath.startsWith(`${root.relativePath}/`)
      ? insidePath
      : `${root.relativePath}/${insidePath}`;
  return resolveInsideRoot(workspaceRoot, relative);
}
