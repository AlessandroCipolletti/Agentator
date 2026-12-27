import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { displayRelative } from "../security/paths.js";

export type FixtureTurnResult = {
  status: "succeeded" | "failed" | "cancelled" | "uncertain";
  result: {
    text: string | null;
    error: string | null;
    usage: { inputTokens: number; outputTokens: number; cost: null } | null;
    durationMs: number;
    terminal: string;
    retryable: boolean;
    model?: string;
    mode?: string;
    artifact?: { rootId: string; relativePath: string; contentHash: string; size: number } | null;
  };
  receipt: Record<string, unknown>;
};

export function fixtureAdapterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FIXTURE_ADAPTER === "1";
}

export async function runFixtureTurn(options: {
  commandId: string;
  turnId: string;
  text: string;
  agentDataDir: string;
  delayMs?: number;
  cancelled: () => boolean;
  workspaceRoot?: string;
  cwd?: string;
  planFolder?: string;
  mode?: string;
  model?: string;
}): Promise<FixtureTurnResult> {
  const started = Date.now();
  const delayMs = Math.max(20, Math.min(15000, options.delayMs ?? 250));
  const slice = 25;
  for (let waited = 0; waited < delayMs; waited += slice) {
    if (options.cancelled()) {
      return finish(options, started, "cancelled", null, "cancelled", false);
    }
    await new Promise((resolve) => setTimeout(resolve, slice));
  }
  if (options.cancelled()) {
    return finish(options, started, "cancelled", null, "cancelled", false);
  }
  if (options.text.includes("FIXTURE_FAIL")) {
    return finish(options, started, "failed", null, "fixture_failed", false);
  }
  if (options.text.includes("FIXTURE_UNCERTAIN")) {
    return finish(options, started, "uncertain", null, "fixture_uncertain", true);
  }
  const text = `Fixture reply: ${options.text}`.slice(0, 8000);
  return finish(options, started, "succeeded", text, null, false);
}

function finish(
  options: {
    commandId: string;
    turnId: string;
    agentDataDir: string;
    workspaceRoot?: string;
    cwd?: string;
    planFolder?: string;
    mode?: string;
    model?: string;
  },
  started: number,
  status: FixtureTurnResult["status"],
  text: string | null,
  error: string | null,
  retryable: boolean,
): FixtureTurnResult {
  const durationMs = Date.now() - started;
  const dir = join(options.agentDataDir, "turns");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, `${options.turnId}.json`),
    JSON.stringify({ commandId: options.commandId, turnId: options.turnId, adapter: "fixture", status, executed: true }) + "\n",
    { mode: 0o600 },
  );
  let artifact: FixtureTurnResult["result"]["artifact"] = null;
  if (status === "succeeded" && options.mode === "plan" && options.workspaceRoot) {
    const cwd = options.cwd && options.cwd !== "" ? options.cwd : options.workspaceRoot;
    const folder = options.planFolder && options.planFolder !== "" ? options.planFolder : "workspace";
    const plansDir = join(cwd, "plans", folder);
    mkdirSync(plansDir, { recursive: true, mode: 0o700 });
    const stored = join(plansDir, `fixture-${options.turnId}.plan.md`);
    const body = `# Fixture plan\n\nThis fixture artifact is application plumbing only.\n`;
    writeFileSync(stored, body, { mode: 0o600 });
    artifact = {
      rootId: "workspace",
      relativePath: displayRelative(options.workspaceRoot, stored),
      contentHash: createHash("sha256").update(body).digest("hex"),
      size: Buffer.byteLength(body),
    };
  }
  return {
    status,
    result: {
      text,
      error,
      usage: status === "succeeded" ? { inputTokens: 8, outputTokens: 12, cost: null } : null,
      durationMs,
      terminal: status,
      retryable,
      model: options.model ?? "fixture",
      mode: options.mode ?? "agent",
      artifact,
    },
    receipt: { commandId: options.commandId, turnId: options.turnId, adapter: "fixture", executed: true, status },
  };
}
