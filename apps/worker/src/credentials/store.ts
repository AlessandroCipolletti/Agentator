import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { profileAllowsModel, VERIFIED_MODELS } from "../provider/catalogue.js";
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
  throttleUntil: string | null;
  permitFailover: boolean;
  retryOnConfirmedReset: boolean;
};

type ProfileFile = {
  profiles: LocalProfile[];
};

export const DEFAULT_ALIAS = "cached-login";

function profilesPath(agentDataDir: string): string {
  return join(agentDataDir, "profiles.json");
}

function expandPermittedModels(models: string[]): string[] {
  const next = [...models];
  for (const model of VERIFIED_MODELS) {
    if (!next.includes(model) && profileAllowsModel(models, model)) next.push(model);
  }
  return next;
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
    throttleUntil: null,
    permitFailover: false,
    retryOnConfirmedReset: false,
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
  const profiles = (Array.isArray(parsed.profiles) ? parsed.profiles : []).map((profile) => ({
    ...profile,
    permitFailover: profile.permitFailover === true,
    retryOnConfirmedReset: profile.retryOnConfirmedReset === true,
    throttleUntil: typeof profile.throttleUntil === "string" ? profile.throttleUntil : null,
    resetAt: typeof profile.resetAt === "string" && !Number.isNaN(Date.parse(profile.resetAt)) ? profile.resetAt : null,
    priority: Number.isInteger(profile.priority) && profile.priority >= 1 && profile.priority <= 1000
      ? profile.priority
      : (profile.method === "cached_login" ? 10 : 100),
    permittedModels: expandPermittedModels(Array.isArray(profile.permittedModels) ? profile.permittedModels : [...VERIFIED_MODELS]),
  }));
  if (!profiles.some((item) => item.alias === DEFAULT_ALIAS)) {
    profiles.unshift(emptyProfile(DEFAULT_ALIAS, "cached_login", maskCachedLogin()));
    saveProfiles(agentDataDir, profiles);
  }
  if (expireLocalHealth(profiles)) {
    saveProfiles(agentDataDir, profiles);
  }
  return profiles;
}

function expireLocalHealth(profiles: LocalProfile[]): boolean {
  let changed = false;
  const now = Date.now();
  for (const profile of profiles) {
    if (profile.health === "throttled" && profile.throttleUntil) {
      const until = Date.parse(profile.throttleUntil);
      if (!Number.isNaN(until) && until <= now) {
        profile.health = "ready";
        profile.blockedReason = null;
        profile.throttleUntil = null;
        changed = true;
      }
    }
    if (profile.health === "exhausted" && profile.resetAt) {
      const reset = Date.parse(profile.resetAt);
      if (!Number.isNaN(reset) && reset <= now) {
        profile.health = "ready";
        profile.blockedReason = null;
        changed = true;
      }
    }
  }
  return changed;
}

export function saveProfiles(agentDataDir: string, profiles: LocalProfile[]): void {
  mkdirSync(agentDataDir, { recursive: true, mode: 0o700 });
  const path = profilesPath(agentDataDir);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ profiles }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export function parsePriority(value: unknown): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
    throw new Error("invalid_priority");
  }
  return parsed;
}

export function listAliases(agentDataDir: string): Array<{
  alias: string;
  method: CredentialMethod;
  maskedIdentifier: string;
  health: CredentialHealth;
  enabled: boolean;
  priority: number;
  resetAt: string | null;
}> {
  return loadProfiles(agentDataDir).map((profile) => ({
    alias: profile.alias,
    method: profile.method,
    maskedIdentifier: profile.maskedIdentifier,
    health: profile.health,
    enabled: profile.enabled,
    priority: profile.priority,
    resetAt: profile.resetAt,
  }));
}

export function addUserApiKey(
  agentDataDir: string,
  alias: string,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
  priority?: number | string,
): LocalProfile {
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
  if (priority !== undefined) {
    profile.priority = parsePriority(priority);
  }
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
  profile.accountAllowanceRef = null;
  profile.allowanceKnown = false;
  profile.lastCheckAt = null;
  profile.resetAt = null;
  profile.throttleUntil = null;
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
      try {
        const priority = parsePriority(row.priority);
        if (profile.priority !== priority) {
          profile.priority = priority;
          changed = true;
        }
      } catch {
        // keep the local priority when remote metadata is out of range
      }
    }
    if (row.policyGroup === null || typeof row.policyGroup === "string") {
      profile.policyGroup = row.policyGroup;
      changed = true;
    }
    if (typeof row.permitFailover === "boolean") {
      profile.permitFailover = row.permitFailover;
      changed = true;
    }
    if (typeof row.retryOnConfirmedReset === "boolean") {
      profile.retryOnConfirmedReset = row.retryOnConfirmedReset;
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
  resetAt: string | null = null,
  throttleUntil: string | null = null,
): void {
  const profiles = loadProfiles(agentDataDir);
  const profile = profiles.find((item) => item.alias === alias);
  if (!profile || !profile.enabled) return;
  const now = new Date().toISOString();
  if (
    profile.health === health
    && profile.blockedReason === blockedReason
    && profile.throttleUntil === (health === "throttled" ? throttleUntil : null)
    && (resetAt === null || profile.resetAt === resetAt)
    && profile.lastCheckAt
  ) {
    const previous = Date.parse(profile.lastCheckAt);
    if (!Number.isNaN(previous) && Date.now() - previous < 2000) {
      return;
    }
  }
  const wasExhausted = profile.health === "exhausted";
  profile.health = health;
  profile.blockedReason = blockedReason;
  profile.lastCheckAt = now;
  if (resetAt) profile.resetAt = resetAt;
  if (health === "ready" && wasExhausted) profile.resetAt = null;
  if (health === "throttled") profile.throttleUntil = throttleUntil;
  if (health !== "throttled") profile.throttleUntil = null;
  if (health === "exhausted" && profile.allowanceKnown && profile.accountAllowanceRef) {
    for (const sibling of profiles) {
      if (sibling.alias === alias) continue;
      if (sibling.allowanceKnown && sibling.accountAllowanceRef === profile.accountAllowanceRef) {
        sibling.health = "exhausted";
        sibling.blockedReason = "shared_pool_exhausted";
        sibling.lastCheckAt = now;
        if (resetAt) sibling.resetAt = resetAt;
      }
    }
  }
  if (health === "ready" && wasExhausted && profile.allowanceKnown && profile.accountAllowanceRef) {
    for (const sibling of profiles) {
      if (sibling.alias === alias) continue;
      if (sibling.allowanceKnown && sibling.accountAllowanceRef === profile.accountAllowanceRef && sibling.health === "exhausted") {
        sibling.health = "ready";
        sibling.blockedReason = null;
        sibling.resetAt = null;
        sibling.lastCheckAt = now;
      }
    }
  }
  saveProfiles(agentDataDir, profiles);
}
