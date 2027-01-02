import { loadWorkerEnv, missingWorkerKeys } from "./config/index.js";
import { readHiddenSecret } from "./credentials/hidden.js";
import { addUserApiKey, describeStore, listAliases, parsePriority, removeProfile, replaceUserApiKey } from "./credentials/store.js";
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

function credentialArgs(): string[] {
  const args = process.argv.slice(3);
  return args[0] === "--" ? args.slice(1) : args;
}

if (command === "credentials-add" || command === "credentials-replace") {
  const args = credentialArgs();
  const alias = args[0] ?? "";
  try {
    if (alias === "") {
      throw new Error("invalid_alias");
    }
    if (command === "credentials-add" && args.length > 2) {
      throw new Error("unexpected_argument");
    }
    if (command === "credentials-replace" && args.length > 1) {
      throw new Error("unexpected_argument");
    }
    const priority = command === "credentials-add" && args[1] !== undefined
      ? parsePriority(args[1])
      : undefined;
    const secret = await readHiddenSecret("Grok API key (Cmd+V, then Enter): ");
    const profile = command === "credentials-add"
      ? addUserApiKey(agentDataDir(), alias, secret, process.env, priority)
      : replaceUserApiKey(agentDataDir(), alias, secret);
    console.log(`${command === "credentials-add" ? "added" : "replaced"} alias ${profile.alias} (${profile.maskedIdentifier})`);
    if (command === "credentials-add") {
      console.log(`priority ${profile.priority}`);
    }
    console.log(describeStore());
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "credential update failed");
    process.exit(1);
  }
}

if (command === "credentials-list") {
  try {
    if (credentialArgs().length > 0) {
      throw new Error("unexpected_argument");
    }
    for (const profile of listAliases(agentDataDir())) {
      console.log([
        profile.alias,
        profile.method,
        profile.maskedIdentifier,
        profile.health,
        profile.enabled ? "enabled" : "disabled",
        String(profile.priority),
        profile.resetAt ?? "-",
      ].join("\t"));
    }
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "credential list failed");
    process.exit(1);
  }
}

if (command === "credentials-remove") {
  const args = credentialArgs();
  const alias = args[0] ?? "";
  try {
    if (args.length > 1) {
      throw new Error("unexpected_argument");
    }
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
