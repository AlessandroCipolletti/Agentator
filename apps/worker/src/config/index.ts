import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type WorkerConfig = {
  controlPlaneUrl: string;
  workerId: string;
  workspaceRoot: string;
  maxConcurrentSessions: number;
  pollIntervalMs: number;
  grokAdapter: string;
  agentDataDir: string;
  fixtureAdapter: boolean;
};

const REQUIRED = [
  "CONTROL_PLANE_URL",
  "WORKER_ID",
  "WORKER_SECRET_REF",
  "WORKSPACE_ROOT",
  "MAX_CONCURRENT_SESSIONS",
  "POLL_INTERVAL_MS",
  "GROK_ADAPTER",
  "AGENT_DATA_DIR",
] as const;

function parseEnvFile(path: string): Record<string, string> {
  try {
    const values: Record<string, string> = {};
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const index = trimmed.indexOf("=");
      values[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
    return values;
  } catch {
    return {};
  }
}

export function loadWorkerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const files = [
    resolve(repoRoot, ".env"),
    resolve(repoRoot, ".env.local"),
    resolve(process.cwd(), ".env.local"),
  ];
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const file of files) {
    const parsed = parseEnvFile(file);
    for (const [key, value] of Object.entries(parsed)) {
      if (merged[key] === undefined || merged[key] === "") {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export function missingWorkerKeys(env: NodeJS.ProcessEnv = loadWorkerEnv()): string[] {
  return REQUIRED.filter((key) => {
    const value = env[key];
    return !value || value.startsWith("<");
  });
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = loadWorkerEnv()): WorkerConfig {
  const missing = missingWorkerKeys(env);
  if (missing.length > 0) {
    throw new Error(`Worker config invalid: ${missing.join(", ")}`);
  }
  const grokAdapter = env.GROK_ADAPTER as string;
  const fixtureAdapter = env.FIXTURE_ADAPTER === "1";
  if (fixtureAdapter && grokAdapter === "acp-stdio") {
    throw new Error("Worker config invalid: FIXTURE_ADAPTER cannot override GROK_ADAPTER=acp-stdio");
  }
  if (!fixtureAdapter && grokAdapter !== "acp-stdio") {
    throw new Error("Worker config invalid: GROK_ADAPTER");
  }
  return {
    controlPlaneUrl: env.CONTROL_PLANE_URL as string,
    workerId: env.WORKER_ID as string,
    workspaceRoot: env.WORKSPACE_ROOT as string,
    maxConcurrentSessions: Number(env.MAX_CONCURRENT_SESSIONS),
    pollIntervalMs: Number(env.POLL_INTERVAL_MS),
    grokAdapter,
    agentDataDir: env.AGENT_DATA_DIR as string,
    fixtureAdapter,
  };
}
