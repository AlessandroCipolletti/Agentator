import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveInsideRoot } from "../security/paths.js";
import type { WorkerJournal } from "../journal/sqlite.js";
import { scanWorkspace, type InventoryFolder } from "../workspace/inventory.js";

export const ALLOWED_COMMANDS = new Set(["inventory.refresh", "fixture.echo"]);

export type FixtureResult = {
  status: "succeeded" | "failed" | "rejected";
  result: Record<string, unknown>;
  receipt: Record<string, unknown>;
  folders?: InventoryFolder[];
};

export function executeFixtureCommand(options: {
  type: string;
  payload: Record<string, unknown>;
  workspaceRoot: string;
  agentDataDir: string;
  journal: WorkerJournal;
  commandId: string;
}): FixtureResult {
  if (!ALLOWED_COMMANDS.has(options.type)) {
    return {
      status: "rejected",
      result: { reason: "unauthorized_command" },
      receipt: { commandId: options.commandId, executed: false },
    };
  }
  for (const key of Object.keys(options.payload)) {
    if (!["message", "folderId", "reason"].includes(key)) {
      return {
        status: "rejected",
        result: { reason: "unauthorized_payload" },
        receipt: { commandId: options.commandId, executed: false },
      };
    }
  }
  if (options.type === "inventory.refresh") {
    const folders = scanWorkspace(options.workspaceRoot, options.journal);
    const folderCount = folders.filter((folder) => folder.status === "available").length;
    return {
      status: "succeeded",
      result: { folderCount },
      receipt: { commandId: options.commandId, folderCount },
      folders,
    };
  }
  const folderId = typeof options.payload.folderId === "string" ? options.payload.folderId : null;
  if (folderId) {
    const relative = options.journal.mappedRelative(folderId);
    const mappedCanonical = options.journal.mappedPath(folderId);
    if (!relative || !mappedCanonical) {
      return {
        status: "failed",
        result: { reason: "invalid_scope" },
        receipt: { commandId: options.commandId, executed: false },
      };
    }
    try {
      const current = resolveInsideRoot(options.workspaceRoot, relative);
      if (current !== mappedCanonical) {
        return {
          status: "failed",
          result: { reason: "invalid_scope" },
          receipt: { commandId: options.commandId, executed: false },
        };
      }
    } catch {
      return {
        status: "failed",
        result: { reason: "invalid_scope" },
        receipt: { commandId: options.commandId, executed: false },
      };
    }
  }
  const message = typeof options.payload.message === "string" ? options.payload.message.slice(0, 200) : "fixture";
  const receiptsDir = join(options.agentDataDir, "receipts");
  mkdirSync(receiptsDir, { recursive: true, mode: 0o700 });
  const receiptPath = join(receiptsDir, `${options.commandId}.json`);
  if (existsSync(receiptPath)) {
    const previous = JSON.parse(readFileSync(receiptPath, "utf8")) as { message?: string };
    return {
      status: "succeeded",
      result: { message: previous.message ?? message, receipt: `receipts/${options.commandId}.json`, replayed: true },
      receipt: { commandId: options.commandId, message: previous.message ?? message, executed: true, replayed: true },
    };
  }
  writeFileSync(receiptPath, JSON.stringify({ commandId: options.commandId, message, executed: true }) + "\n", {
    mode: 0o600,
  });
  return {
    status: "succeeded",
    result: { message, receipt: `receipts/${options.commandId}.json` },
    receipt: { commandId: options.commandId, message, executed: true },
  };
}
