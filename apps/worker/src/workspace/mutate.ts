import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalizeBestEffort, canonicalizeExisting, isInsideRoot } from "../security/paths.js";
import type { WorkerJournal } from "../journal/sqlite.js";
import { validateWorkspaceCommand } from "./commands.js";
import { scanWorkspace, type InventoryFolder } from "./inventory.js";

export type WorkspaceMutationResult = {
  status: "succeeded" | "failed" | "rejected";
  result: Record<string, unknown>;
  receipt: Record<string, unknown>;
  folders?: InventoryFolder[];
};

export function executeWorkspaceCommand(options: {
  type: string;
  payload: Record<string, unknown>;
  workspaceRoot: string;
  journal: WorkerJournal;
  commandId: string;
  env?: NodeJS.ProcessEnv;
}): WorkspaceMutationResult {
  if (options.payload.authorized !== true) {
    return rejected(options.commandId, "unauthorized_command");
  }
  if (options.payload.scopeKind === "project" || typeof options.payload.projectId === "string") {
    return rejected(options.commandId, "project_scope_forbidden");
  }
  let validated: { destination: string; url?: string };
  try {
    validated = validateWorkspaceCommand(options.type, options.payload);
  } catch (error) {
    return rejected(options.commandId, error instanceof Error ? error.message : "invalid_destination");
  }

  const root = canonicalizeExisting(options.workspaceRoot);
  const destination = confinedDestination(root, validated.destination);
  if (!destination) {
    return rejected(options.commandId, "invalid_destination");
  }
  if (existsSync(destination)) {
    return failed(options.commandId, "destination_exists");
  }

  try {
    mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
    if (options.type === "workspace.create_folder") {
      mkdirSync(destination, { recursive: false, mode: 0o755 });
    } else if (options.type === "workspace.clone_repo") {
      cloneRepository(validated.url ?? "", destination, options.env ?? process.env);
    } else {
      return rejected(options.commandId, "unauthorized_command");
    }
  } catch (error) {
    return failed(options.commandId, error instanceof Error ? error.message : "workspace_mutation_failed");
  }

  if (!existsSync(destination) || !statSync(destination).isDirectory()) {
    return failed(options.commandId, "workspace_mutation_failed");
  }

  let folders: InventoryFolder[] | undefined;
  let inventoryError: string | null = null;
  try {
    folders = scanWorkspace(root, options.journal);
  } catch (error) {
    inventoryError = error instanceof Error ? error.message : "inventory_refresh_failed";
  }

  return {
    status: inventoryError ? "failed" : "succeeded",
    result: {
      destination: validated.destination,
      executed: true,
      inventoryRefreshed: inventoryError === null,
      error: inventoryError,
    },
    receipt: {
      commandId: options.commandId,
      executed: true,
      destination: validated.destination,
      inventoryRefreshed: inventoryError === null,
    },
    folders,
  };
}

function confinedDestination(root: string, relativePath: string): string | null {
  const joined = join(root, relativePath);
  const canonical = canonicalizeBestEffort(joined);
  if (!isInsideRoot(root, canonical) || canonical === root) {
    return null;
  }
  const parent = canonicalizeBestEffort(dirname(joined));
  if (!isInsideRoot(root, parent) && parent !== root) {
    return null;
  }
  return canonical;
}

function cloneRepository(url: string, destination: string, env: NodeJS.ProcessEnv): void {
  const host = new URL(url).hostname.toLowerCase();
  const fixtureRemote = typeof env.FIXTURE_CLONE_REMOTE === "string" ? env.FIXTURE_CLONE_REMOTE : "";
  const source = host === "example.invalid" && fixtureRemote !== "" ? fixtureRemote : url;
  if (host === "example.invalid" && fixtureRemote === "") {
    throw new Error("clone_remote_unavailable");
  }
  const cloned = spawnSync("git", ["clone", "--", source, destination], {
    encoding: "utf8",
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  if (cloned.status !== 0) {
    throw new Error("clone_failed");
  }
}

function rejected(commandId: string, reason: string): WorkspaceMutationResult {
  return {
    status: "rejected",
    result: { reason, executed: false },
    receipt: { commandId, executed: false, reason },
  };
}

function failed(commandId: string, reason: string): WorkspaceMutationResult {
  return {
    status: "failed",
    result: { reason, executed: false },
    receipt: { commandId, executed: false, reason },
  };
}
