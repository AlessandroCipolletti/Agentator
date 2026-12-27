import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./security/index.js";

const MAX_BYTES = 1_000_000;
const KEEP = 3;

export function workerLog(agentDataDir: string, event: string, fields: Record<string, unknown> = {}): void {
  const directory = join(agentDataDir, "logs");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "worker.log");
  rotateIfNeeded(path);
  const payload = redactRecord({
    ts: new Date().toISOString(),
    event,
    ...fields,
  });
  appendFileSync(path, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function rotateIfNeeded(path: string): void {
  if (!existsSync(path) || statSync(path).size < MAX_BYTES) return;
  for (let index = KEEP; index >= 1; index -= 1) {
    const from = index === 1 ? path : `${path}.${index - 1}`;
    const to = `${path}.${index}`;
    if (existsSync(from)) renameSync(from, to);
  }
}

function redactRecord(value: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (/password|secret|token|authorization|cookie/i.test(key)) {
      clean[key] = "[redacted]";
      continue;
    }
    if (typeof item === "string") {
      clean[key] = redactSecrets(item, []).replace(/(password|secret|token|authorization|cookie|bearer)\s*[:=]\s*\S+/gi, "$1=[redacted]");
      continue;
    }
    clean[key] = item;
  }
  return clean;
}
