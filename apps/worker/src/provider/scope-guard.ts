import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalizeExisting, isInsideRoot, resolveInsideRoot } from "../security/paths.js";
import type { WorkerJournal } from "../journal/sqlite.js";
import type { ResolvedScope, ScopeAccess, ScopeRoot, ScopeSnapshot } from "./types.js";

export function parseScopeSnapshot(value: unknown): ScopeSnapshot {
  if (!value || typeof value !== "object") {
    throw new Error("broken_scope");
  }
  const raw = value as Record<string, unknown>;
  const kind = raw.kind === "project" || raw.kind === "global" ? raw.kind : null;
  const workspaceId = typeof raw.workspaceId === "string" ? raw.workspaceId : "";
  const primaryRootId = typeof raw.primaryRootId === "string" ? raw.primaryRootId : "";
  const roots = Array.isArray(raw.roots) ? raw.roots : [];
  if (!kind || workspaceId === "" || primaryRootId === "" || (kind === "project" && roots.length === 0)) {
    throw new Error("broken_scope");
  }
  const parsed: ScopeRoot[] = [];
  for (const item of roots) {
    if (!item || typeof item !== "object") throw new Error("broken_scope");
    const root = item as Record<string, unknown>;
    const folderId = typeof root.folderId === "string" ? root.folderId : "";
    const relativePath = typeof root.relativePath === "string" ? root.relativePath : "";
    const access: ScopeAccess = root.access === "read_only" ? "read_only" : "read_write";
    if (folderId === "" || relativePath === "") throw new Error("broken_scope");
    parsed.push({ folderId, relativePath, access });
  }
  return { kind, workspaceId, primaryRootId, roots: parsed };
}

export function resolveSessionScope(
  workspaceRoot: string,
  journal: WorkerJournal,
  snapshot: ScopeSnapshot,
  agentDataDir: string,
): ResolvedScope {
  const canonicalWorkspace = canonicalizeExisting(workspaceRoot);
  const resolvedRoots = snapshot.roots.map((root) => {
    const mapped = journal.mappedPath(root.folderId);
    const mappedRelative = journal.mappedRelative(root.folderId);
    if (mappedRelative && mappedRelative !== root.relativePath) {
      throw new Error("broken_scope");
    }
    const current = resolveInsideRoot(canonicalWorkspace, root.relativePath);
    if (mapped && mapped !== current) {
      throw new Error("broken_scope");
    }
    if (snapshot.kind === "project" && current === canonicalWorkspace) {
      throw new Error("outside_scope");
    }
    return { ...root, canonical: current };
  });

  const primary =
    snapshot.kind === "project"
      ? resolvedRoots.find((root) => root.folderId === snapshot.primaryRootId)
      : { canonical: canonicalWorkspace, access: "read_write" as const };
  if (!primary) {
    throw new Error("broken_scope");
  }
  if (snapshot.kind === "project" && primary.canonical === canonicalWorkspace) {
    throw new Error("outside_scope");
  }

  const selected = new Set(resolvedRoots.map((root) => root.canonical));
  const deny = new Set<string>();
  deny.add(canonicalizeExisting(agentDataDir));
  const ssh = join(homedir(), ".ssh");
  if (existsSync(ssh)) deny.add(canonicalizeExisting(ssh));
  for (const keychainDir of [join(homedir(), "Library", "Keychains"), "/Library/Keychains"]) {
    if (existsSync(keychainDir)) deny.add(canonicalizeExisting(keychainDir));
  }
  if (snapshot.kind === "project") {
    for (const name of readdirSync(canonicalWorkspace)) {
      if (!name || name.startsWith(".")) continue;
      const candidate = join(canonicalWorkspace, name);
      try {
        const canonical = canonicalizeExisting(candidate);
        if (!selected.has(canonical) && isInsideRoot(canonicalWorkspace, canonical)) {
          deny.add(canonical);
        }
      } catch {
        // missing siblings are ignored
      }
    }
  }

  const cwd = snapshot.kind === "global" ? canonicalWorkspace : primary.canonical;
  const profileName = `agentator-${createHash("sha256").update(cwd).digest("hex").slice(0, 12)}`;
  const extraWrite =
    snapshot.kind === "global"
      ? []
      : resolvedRoots.filter((root) => root.access === "read_write" && root.canonical !== cwd).map((root) => root.canonical);
  const cwdWritable = snapshot.kind === "global" || primary.access === "read_write";
  return {
    snapshot,
    cwd,
    readWrite: cwdWritable ? [cwd, ...extraWrite] : extraWrite,
    readOnly: snapshot.kind === "global" ? [] : resolvedRoots.filter((root) => root.access === "read_only").map((root) => root.canonical),
    deny: [...deny],
    profileName,
  };
}

export function permissionLaunchArgs(scope: ResolvedScope): string[] {
  const args: string[] = ["--allow", "Read", "--allow", "Grep"];
  const writable = [scope.cwd, ...scope.readWrite];
  for (const root of writable) {
    args.push("--allow", `Edit(${root}/**)`, "--allow", `Write(${root}/**)`);
  }
  for (const root of scope.readOnly) {
    args.push("--deny", `Edit(${root}/**)`, "--deny", `Write(${root}/**)`);
  }
  for (const root of scope.deny) {
    args.push("--deny", `Read(${root}/**)`, "--deny", `Edit(${root}/**)`, "--deny", `Write(${root}/**)`);
  }
  for (const rule of [
    "Bash(rm -rf *)",
    "Bash(sudo *)",
    "Bash(git push --force*)",
    "Bash(git push -f*)",
    "Bash(git push --force-with-lease*)",
    "Bash(git reset*)",
    "Bash(git clean*)",
    "Bash(git stash*)",
    "Bash(git pull*)",
    "Bash(git -C * push --force*)",
    "Bash(git -C * push -f*)",
    "Bash(git -C * push --force-with-lease*)",
    "Bash(git -C * reset*)",
    "Bash(git -C * clean*)",
    "Bash(git -C * stash*)",
    "Bash(git -C * pull*)",
    "Bash(git rebase*)",
    "Bash(git -C * rebase*)",
    "Bash(git worktree*)",
    "Bash(git -C * worktree*)",
    "Bash(chmod *)",
    "Bash(chown *)",
    "Bash(chgrp *)",
    "Bash(setfacl *)",
  ]) {
    args.push("--deny", rule);
  }
  return args;
}

export function writeSandboxProfile(scope: ResolvedScope): void {
  const dir = join(scope.cwd, ".grok");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines = [
    `[profiles.${scope.profileName}]`,
    `extends = "strict"`,
    `restrict_network = true`,
    `read_write = [${scope.readWrite.map((item) => JSON.stringify(item)).join(", ")}]`,
    `read_only = [${scope.readOnly.map((item) => JSON.stringify(item)).join(", ")}]`,
    `deny = [${scope.deny.map((item) => JSON.stringify(item)).join(", ")}]`,
    "",
  ];
  writeFileSync(join(dir, "sandbox.toml"), lines.join("\n"), { mode: 0o600 });
}
