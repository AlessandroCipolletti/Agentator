import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { AUTH_IDENTITY_REF } from "../provider/types.js";

const ALLOWED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SHELL",
  "TERM",
] as const;

const BLOCKED_ENV = [
  "XAI_API_KEY",
  "GROK_BUILD_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_API_KEY_FILE",
  "CURSOR_SERVICE_ACCOUNT_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "WORKER_SECRET_REF",
  "APP_PASSWORD_HASH",
  "DB_PASSWORD",
  "VAPID_PRIVATE_KEY",
];

export type CredentialReference = {
  kind: "cached-grok-login" | "user-api-key";
  identityRef: string;
};

export function authorizedCredentialRef(value = AUTH_IDENTITY_REF): CredentialReference {
  if (value === AUTH_IDENTITY_REF) {
    return { kind: "cached-grok-login", identityRef: AUTH_IDENTITY_REF };
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(value)) {
    throw new Error("unsupported_credential_ref");
  }
  return { kind: "user-api-key", identityRef: value };
}

function isolatedAuthPath(): string {
  return join(tmpdir(), "agentator-no-cached-login.json");
}

export function injectProfileCredential(env: NodeJS.ProcessEnv, secret: string | null): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.CURSOR_API_KEY;
  delete clean.XAI_API_KEY;
  delete clean.GROK_BUILD_API_KEY;
  delete clean.GROK_AUTH_PATH;
  if (secret) {
    const authPath = isolatedAuthPath();
    try {
      unlinkSync(authPath);
    } catch {
      // The isolated auth file must stay absent so cached login cannot win.
    }
    clean.XAI_API_KEY = secret;
    clean.GROK_AUTH_PATH = authPath;
  }
  return clean;
}

export function sanitizeAgentEnv(host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_ENV) {
    const value = host[key];
    if (typeof value === "string" && value !== "") {
      clean[key] = value;
    }
  }
  if (!clean.PATH) {
    clean.PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin";
  }
  if (!clean.HOME) {
    throw new Error("HOME is required for the cached Grok login");
  }
  clean.GROK_DISABLE_AUTOUPDATER = "1";
  clean.GROK_MEMORY = "0";
  for (const key of BLOCKED_ENV) {
    delete clean[key];
  }
  return clean;
}

export function resolveGrokExecutable(host: NodeJS.ProcessEnv = process.env): string {
  const override = host.GROK_BIN;
  if (typeof override === "string" && override !== "") {
    if (!isAbsolute(override) || basename(override) !== "grok") {
      throw new Error("untrusted_executable");
    }
    if (!existsSync(override)) {
      throw new Error("adapter_missing");
    }
    return override;
  }
  const home = host.HOME;
  const candidates = [
    home ? `${home.replace(/\/$/, "")}/.local/bin/grok` : "",
    "/usr/local/bin/grok",
    "/opt/homebrew/bin/grok",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("adapter_missing");
}

export function envContainsSecrets(env: NodeJS.ProcessEnv, secrets: string[]): boolean {
  const encoded = JSON.stringify(env);
  return secrets.some((secret) => secret !== "" && encoded.includes(secret));
}
