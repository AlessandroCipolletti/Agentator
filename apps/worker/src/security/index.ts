import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function describeSecurity(): string {
  return "Worker credentials stay independent of browser cookies. Canonical path checks fail closed.";
}

export { assertOwnedDirectory, assertPrivateDataDir, resolveInsideRoot, isInsideRoot } from "./paths.js";
export { authorizedCredentialRef, resolveGrokExecutable, sanitizeAgentEnv } from "./env.js";

export function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce((current, secret) => {
    if (!secret) return current;
    return current.split(secret).join("[redacted]");
  }, text);
}

export function resolveWorkerSecret(secretRef: string): string {
  if (secretRef.startsWith("file:")) {
    const path = secretRef.slice("file:".length);
    return readFileSync(path, "utf8").trim();
  }
  if (secretRef.startsWith("keychain:")) {
    const account = secretRef.slice("keychain:".length);
    if (!account) {
      throw new Error("Keychain worker secret ref is missing an account");
    }
    return execFileSync("security", ["find-generic-password", "-s", "agentator-worker", "-a", account, "-w"], {
      encoding: "utf8",
    }).trim();
  }
  throw new Error("Worker secret ref must be a private file: or keychain: reference");
}
