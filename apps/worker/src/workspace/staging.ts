import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function stagingDir(agentDataDir: string): string {
  const dir = join(agentDataDir, "staging");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export function stageBytes(options: {
  agentDataDir: string;
  id: string;
  bytes: Buffer;
  expectedHash: string;
  expectedSize: number;
}): { path: string; hash: string; size: number } {
  if (!/^[0-9a-f-]{36}$/i.test(options.id)) {
    throw new Error("invalid_attachment");
  }
  if (options.bytes.length !== options.expectedSize) {
    throw new Error("attachment_mismatch");
  }
  const hash = createHash("sha256").update(options.bytes).digest("hex");
  const expected = options.expectedHash.startsWith("sha256:") ? options.expectedHash.slice(7) : options.expectedHash;
  if (hash !== expected) {
    throw new Error("attachment_mismatch");
  }
  const path = join(stagingDir(options.agentDataDir), options.id);
  writeFileSync(path, options.bytes, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path, hash, size: options.bytes.length };
}

export function readStaged(path: string): Buffer {
  return readFileSync(path);
}

export function cleanupStaleStaging(agentDataDir: string, activePaths: Iterable<string>, maxAgeMs = 86_400_000): number {
  const dir = stagingDir(agentDataDir);
  const keep = new Set([...activePaths].filter((path) => path !== ""));
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (keep.has(path)) continue;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      unlinkSync(path);
      removed += 1;
    } catch {
      // a concurrent reader may already have removed the file
    }
  }
  return removed;
}
