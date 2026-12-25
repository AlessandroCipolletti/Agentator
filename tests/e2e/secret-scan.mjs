import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const roots = ["apps/web/dist", "apps/server/public", "apps/worker/dist", "packages/contracts/dist"];
const forbidden = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path);
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (
      text.includes("APP_PASSWORD_HASH=") ||
      text.includes("WORKER_SECRET=") ||
      text.includes("agentator-local-dev") ||
      /\$2y\$\d{2}\$/.test(text)
    ) {
      forbidden.push(path);
    }
  }
}

for (const root of roots) {
  try {
    walk(root);
  } catch {
    // Build output may be absent until pnpm build.
  }
}

assert.deepEqual(forbidden, []);
console.log("PASS secret scan of public and built assets");
