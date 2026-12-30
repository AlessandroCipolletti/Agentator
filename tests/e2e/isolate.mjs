import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const envText = readFileSync(join(repo, ".env"), "utf8");
const liveName = envText
  .split("\n")
  .map((line) => line.trim())
  .find((line) => line.startsWith("DB_NAME="))
  ?.slice("DB_NAME=".length)
  .trim();
const testName = process.env.AGENTATOR_TEST_DB_NAME?.trim() || "agentator_test";
const testStorage = process.env.AGENTATOR_TEST_STORAGE_PATH?.trim() || "/tmp/agentator-test-private";

if (!liveName) {
  throw new Error("E2E tests refused to start: local DB_NAME is missing.");
}
if (testName === liveName) {
  throw new Error(`E2E tests refused to use the local product database '${liveName}'.`);
}

process.env.DB_NAME = testName;
process.env.PRIVATE_STORAGE_PATH = testStorage;
process.env.AGENTATOR_TEST_RESET = process.env.AGENTATOR_TEST_RESET ?? "1";

const prepared = spawnSync("php", ["apps/server/tests/bootstrap.php", "--reset"], {
  cwd: repo,
  encoding: "utf8",
  env: process.env,
});
if (prepared.status !== 0) {
  throw new Error(prepared.stderr || prepared.stdout || "Unable to prepare the isolated test database.");
}
