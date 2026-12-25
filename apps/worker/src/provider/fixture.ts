import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FixtureTurnResult = {
  status: "succeeded" | "failed" | "cancelled" | "uncertain";
  result: {
    text: string | null;
    error: string | null;
    usage: { inputTokens: number; outputTokens: number; cost: null } | null;
    durationMs: number;
    terminal: string;
    retryable: boolean;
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
  options: { commandId: string; turnId: string; agentDataDir: string },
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
  return {
    status,
    result: {
      text,
      error,
      usage: status === "succeeded" ? { inputTokens: 8, outputTokens: 12, cost: null } : null,
      durationMs,
      terminal: status,
      retryable,
    },
    receipt: { commandId: options.commandId, turnId: options.turnId, adapter: "fixture", executed: true, status },
  };
}
