import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const roots = ["apps/web/dist", "apps/server/public", "apps/worker/dist", "packages/contracts/dist"];
const forbidden = [];
const skipFiles = new Set(["tests/e2e/secret-scan.mjs"]);
const localSecretFiles = [".env", ".env.local", ".env.deploy", ".env.production", "tests/fixtures/.auth-local"];
const DUMMY_HASH = "$2y$12$iseFBVgSzXQSFXzWTLwDXeC9fEwaI/A0lgmaIlqBWPFyLb57PGXuq";

function looksSecret(text, path) {
  if (skipFiles.has(path)) return false;
  const withoutDummy = text.split(DUMMY_HASH).join("");
  return (
    (text.includes("APP_PASSWORD_HASH=") && !text.includes("APP_PASSWORD_HASH=<")) ||
    (text.includes("WORKER_SECRET=") && !text.includes("WORKER_SECRET=<")) ||
    text.includes("agentator-local-dev") ||
    /\$2y\$\d{2}\$/.test(withoutDummy) ||
    /BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY/.test(text) ||
    /VAPID_PRIVATE_KEY=(?!<secret>)\S+/.test(text)
  );
}

function scanFile(path) {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  if (looksSecret(text, path)) forbidden.push(path);
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walk(path);
      continue;
    }
    scanFile(relative(".", path) === path ? path : relative(".", path) || path);
  }
}

for (const root of roots) {
  try {
    walk(root);
  } catch {
    // Build output may be absent until pnpm build.
  }
}

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

for (const path of [...tracked, ...untracked]) {
  if (path.startsWith("apps/server/vendor/")) continue;
  scanFile(path);
}

for (const lockfile of ["pnpm-lock.yaml", "apps/server/composer.lock", "scripts/provider-smoke/pnpm-lock.yaml"]) {
  scanFile(lockfile);
}

for (const local of localSecretFiles) {
  assert.equal(tracked.includes(local), false, `${local} must stay untracked`);
}

assert.deepEqual([...new Set(forbidden)], []);
console.log("PASS secret scan of public files, built assets, lockfiles, and the working tree");
