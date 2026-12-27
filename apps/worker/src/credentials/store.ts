import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERIFIED_MODELS } from "../provider/catalogue.js";
import { aliasValid, looksLikeInferenceKey, maskCachedLogin, maskSecret } from "./mask.js";
import { deleteSecret, readSecret, secretStoreKind, writeSecret } from "./secret-store.js";

export type CredentialMethod = "cached_login" | "user_api_key";
export type CredentialHealth = "unknown" | "ready" | "exhausted" | "throttled" | "auth_failed" | "disabled" | "unavailable";

export type LocalProfile = {
  id: string;
  alias: string;
  method: CredentialMethod;
  providerProduct: "grok-build";
  maskedIdentifier: string;
  enabled: boolean;
  permittedModels: string[];
  allowFast: boolean;
  allowPaidThirdParty: boolean;
  priority: number;
  policyGroup: string | null;
  health: CredentialHealth;
  lastCheckAt: string | null;
  accountAllowanceRef: string | null;
  allowanceKnown: boolean;
  remainingQuotaStatus: "unknown";
  blockedReason: string | null;
  resetAt: string | null;
};

type ProfileFile = {
  profiles: LocalProfile[];
};

export const DEFAULT_ALIAS = "cached-login";

function profilesPath(agentDataDir: string): string {
  return join(agentDataDir, "profiles.json");
}

function emptyProfile(alias: string, method: CredentialMethod, masked: string): LocalProfile {
  return {
    id: randomUUID(),
    alias,
    method,
    providerProduct: "grok-build",
    maskedIdentifier: masked,
    enabled: true,
    permittedModels: [...VERIFIED_MODELS],
    allowFast: false,
    allowPaidThirdParty: false,
    priority: method === "cached_login" ? 10 : 100,
    policyGroup: null,
    health: "unknown",
    lastCheckAt: null,
    accountAllowanceRef: null,
    allowanceKnown: false,
    remainingQuotaStatus: "unknown",
    blockedReason: null,
    resetAt: null,
  };
}

export function loadProfiles(agentDataDir: string): LocalProfile[] {
  mkdirSync(agentDataDir, { recursive: true, mode: 0o700 });
  chmodSync(agentDataDir, 0o700);
  const path = profilesPath(agentDataDir);
  if (!existsSync(path)) {
    const initial = [emptyProfile(DEFAULT_ALIAS, "cached_login", maskCachedLogin())];
    saveProfiles(agentDataDir, initial);
    return initial;
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ProfileFile;
  const profiles = Array.isArray(parsed.profiles) ? parsed.profiles : [];
  if (!profiles.some((item) => item.alias === DEFAULT_ALIAS)) {
    profiles.unshift(emptyProfile(DEFAULT_ALIAS, "cached_login", maskCachedLogin()));
    saveProfiles(agentDataDir, profiles);
  }
  return profiles;
}

export function saveProfiles(agentDataDir: string, profiles: LocalProfile[]): void {
  mkdirSync(agentDataDir, { recursive: true, mode: 0o700 });
  const path = profilesPath(agentDataDir);
  writeFileSync(path, `${JSON.stringify({ profiles }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

export function listAliases(agentDataDir: string): Array<{ alias: string; method: CredentialMethod; maskedIdentifier: string; health: CredentialHealth; enabled: boolean }> {
  return loadProfiles(agentDataDir).map((profile) => ({
    alias: profile.alias,
    method: profile.method,
    maskedIdentifier: profile.maskedIdentifier,
    health: profile.health,
    enabled: profile.enabled,
  }));
}

export function addUserApiKey(agentDataDir: string, alias: string, secret: string, env: NodeJS.ProcessEnv = process.env): LocalProfile {
  if (!aliasValid(alias) || alias === DEFAULT_ALIAS) {
    throw new Error("invalid_alias");
  }
  if (secret.trim() === "") {
    throw new Error("missing_secret");
  }
  if (looksLikeInferenceKey(secret)) {
    throw new Error("inference_key_rejected");
  }
  const profiles = loadProfiles(agentDataDir);
  if (profiles.some((item) => item.alias === alias)) {
    throw new Error("alias_exists");
  }
  const profile = emptyProfile(alias, "user_api_key", maskSecret(secret));
  writeSecret(agentDataDir, profile.id, secret.trim(), env);
  profiles.push(profile);
  saveProfiles(agentDataDir, profiles);
  return profile;
}

export function replaceUserApiKey(agentDataDir: string, alias: string, secret: string, env: NodeJS.ProcessEnv = process.env): LocalProfile {
  if (looksLikeInferenceKey(secret)) {
    throw new Error("inference_key_rejected");
  }
  const profiles = loadProfiles(agentDataDir);
  const profile = profiles.find((item) => item.alias === alias);
  if (!profile || profile.method !== "user_api_key") {
    throw new Error("missing_profile");
  }
  writeSecret(agentDataDir, profile.id, secret.trim(), env);
  profile.maskedIdentifier = maskSecret(secret);
  profile.health = "unknown";
  profile.blockedReason = null;
  saveProfiles(agentDataDir, profiles);
  return profile;
}

export function removeProfile(agentDataDir: string, alias: string, env: NodeJS.ProcessEnv = process.env): void {
  if (alias === DEFAULT_ALIAS) {
    throw new Error("cached_login_required");
  }
  const profiles = loadProfiles(agentDataDir);
  const profile = profiles.find((item) => item.alias === alias);
  if (!profile) {
    throw new Error("missing_profile");
  }
  deleteSecret(agentDataDir, profile.id, env);
  saveProfiles(agentDataDir, profiles.filter((item) => item.alias !== alias));
}

export function findProfile(agentDataDir: string, alias: string): LocalProfile | null {
  return loadProfiles(agentDataDir).find((item) => item.alias === alias) ?? null;
}

export function loadProfileSecret(agentDataDir: string, profile: LocalProfile, env: NodeJS.ProcessEnv = process.env): string | null {
  if (profile.method !== "user_api_key") return null;
  return readSecret(agentDataDir, profile.id, env);
}

export function describeStore(env: NodeJS.ProcessEnv = process.env): string {
  return secretStoreKind(env) === "keychain"
    ? "Secrets stay in the macOS Keychain."
    : "Keychain is unavailable or the test store is selected. Secrets stay in a private file with mode 0600.";
}

export function publicProfiles(agentDataDir: string): LocalProfile[] {
  return loadProfiles(agentDataDir).map((profile) => ({ ...profile, remainingQuotaStatus: "unknown" }));
}

export function applyRemotePolicy(agentDataDir: string, policy: unknown): void {
  if (!Array.isArray(policy)) return;
  const profiles = loadProfiles(agentDataDir);
  let changed = false;
  for (const item of policy) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.alias !== "string") continue;
    const profile = profiles.find((entry) => entry.alias === row.alias);
    if (!profile) continue;
    if (typeof row.enabled === "boolean" && profile.enabled !== row.enabled) {
      profile.enabled = row.enabled;
      changed = true;
    }
    if (Array.isArray(row.permittedModels)) {
      const models = row.permittedModels.filter((model): model is string => typeof model === "string");
      if (models.length > 0) {
        profile.permittedModels = models;
        changed = true;
      }
    }
    if (typeof row.allowFast === "boolean") {
      profile.allowFast = row.allowFast;
      changed = true;
    }
    if (typeof row.allowPaidThirdParty === "boolean") {
      profile.allowPaidThirdParty = row.allowPaidThirdParty;
      changed = true;
    }
    if (typeof row.priority === "number") {
      profile.priority = row.priority;
      changed = true;
    }
    if (row.policyGroup === null || typeof row.policyGroup === "string") {
      profile.policyGroup = row.policyGroup;
      changed = true;
    }
    if (!profile.enabled) {
      profile.health = "disabled";
      profile.blockedReason = "disabled";
      changed = true;
    } else if (profile.health === "disabled") {
      profile.health = "unknown";
      profile.blockedReason = null;
      changed = true;
    }
  }
  if (changed) {
    saveProfiles(agentDataDir, profiles);
  }
}

export function markProfileHealth(
  agentDataDir: string,
  alias: string,
  health: CredentialHealth,
  blockedReason: string | null,
): void {
  const profiles = loadProfiles(agentDataDir);
  const profile = profiles.find((item) => item.alias === alias);
  if (!profile || !profile.enabled) return;
  profile.health = health;
  profile.blockedReason = blockedReason;
  profile.lastCheckAt = new Date().toISOString();
  saveProfiles(agentDataDir, profiles);
}
