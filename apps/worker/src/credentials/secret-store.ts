import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SERVICE = "agentator-credentials";

export type SecretStoreKind = "keychain" | "file";

export function secretStoreKind(env: NodeJS.ProcessEnv = process.env): SecretStoreKind {
  if (env.AGENTATOR_CREDENTIAL_STORE === "file") return "file";
  if (process.platform === "darwin") return "keychain";
  return "file";
}

export function writeSecret(agentDataDir: string, profileId: string, secret: string, env: NodeJS.ProcessEnv = process.env): SecretStoreKind {
  const kind = secretStoreKind(env);
  if (kind === "keychain") {
    try {
      execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", profileId], { stdio: "ignore" });
    } catch {
      // missing entries are fine
    }
    execFileSync("security", ["add-generic-password", "-s", SERVICE, "-a", profileId, "-w", secret], { stdio: "ignore" });
    return "keychain";
  }
  const dir = join(agentDataDir, "credentials");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `${profileId}.secret`);
  writeFileSync(path, secret, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
  return "file";
}

export function readSecret(agentDataDir: string, profileId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const kind = secretStoreKind(env);
  if (kind === "keychain") {
    try {
      return execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", profileId, "-w"], {
        encoding: "utf8",
      }).trim();
    } catch {
      return null;
    }
  }
  const path = join(agentDataDir, "credentials", `${profileId}.secret`);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8").trim();
}

export function deleteSecret(agentDataDir: string, profileId: string, env: NodeJS.ProcessEnv = process.env): void {
  const kind = secretStoreKind(env);
  if (kind === "keychain") {
    try {
      execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", profileId], { stdio: "ignore" });
    } catch {
      // already gone
    }
    return;
  }
  const path = join(agentDataDir, "credentials", `${profileId}.secret`);
  if (existsSync(path)) unlinkSync(path);
}
