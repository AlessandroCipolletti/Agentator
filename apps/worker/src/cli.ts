import { loadWorkerEnv, missingWorkerKeys } from "./config/index.js";
import { readHiddenSecret } from "./credentials/hidden.js";
import { addUserApiKey, describeStore, listAliases, removeProfile, replaceUserApiKey } from "./credentials/store.js";
import { describeAdapterBoundary, SIGNED_OFF_ADAPTER } from "./provider/index.js";
import { describeSecurity } from "./security/index.js";
import { startWorker } from "./runtime.js";

const command = process.argv[2] ?? "check";

function agentDataDir(): string {
  const env = loadWorkerEnv();
  const dir = env.AGENT_DATA_DIR;
  if (!dir || dir.startsWith("<")) {
    throw new Error("AGENT_DATA_DIR is required for local credential operations");
  }
  return dir;
}

if (command === "credentials-add" || command === "credentials-replace") {
  const alias = process.argv[3] ?? "";
  try {
    const secret = await readHiddenSecret("Grok Build user API key: ");
    const profile = command === "credentials-add"
      ? addUserApiKey(agentDataDir(), alias, secret)
      : replaceUserApiKey(agentDataDir(), alias, secret);
    console.log(`${command === "credentials-add" ? "added" : "replaced"} alias ${profile.alias} (${profile.maskedIdentifier})`);
    console.log(describeStore());
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "credential update failed");
    process.exit(1);
  }
}

if (command === "credentials-list") {
  try {
    for (const profile of listAliases(agentDataDir())) {
      console.log(`${profile.alias}\t${profile.method}\t${profile.maskedIdentifier}\t${profile.health}\t${profile.enabled ? "enabled" : "disabled"}`);
    }
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "credential list failed");
    process.exit(1);
  }
}

if (command === "credentials-remove") {
  const alias = process.argv[3] ?? "";
  try {
    removeProfile(agentDataDir(), alias);
    console.log(`removed alias ${alias}`);
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "credential remove failed");
    process.exit(1);
  }
}

if (command === "check") {
  const missing = missingWorkerKeys();
  if (missing.length > 0) {
    console.error(`worker check: config incomplete (${missing.join(", ")})`);
    console.error(`adapter boundary: ${SIGNED_OFF_ADAPTER}`);
    process.exit(1);
  }
  console.log("worker check: config present");
  console.log(describeAdapterBoundary());
  console.log(describeSecurity());
  process.exit(0);
}

if (command === "start") {
  process.on("unhandledRejection", (error: unknown) => {
    console.error(`worker unhandled rejection: ${error instanceof Error ? error.message : "unknown"}`);
  });
  startWorker().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "worker start failed");
    process.exit(1);
  });
} else if (!["credentials-add", "credentials-replace", "credentials-list", "credentials-remove"].includes(command)) {
  console.error(`unknown worker command: ${command}`);
  process.exit(1);
}
