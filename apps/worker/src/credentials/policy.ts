import { profileAllowsModel, validateLocalSelection } from "../provider/catalogue.js";
import { findProfile, loadProfiles, loadProfileSecret, type LocalProfile } from "./store.js";

export type BudgetSnapshot = {
  maxTurns: number | null;
  timeCapSeconds: number | null;
  maxParallelSessions: number;
  hardDollarCap: number | null;
  requirePreciseDollarCap: boolean;
  billedClass?: string | null;
};

export type DispatchDecision = {
  profile: LocalProfile;
  secret: string | null;
  identityRef: string;
};

const BLOCKING_HEALTH = new Set(["disabled", "auth_failed", "unavailable", "exhausted", "throttled"]);

function throttleActive(profile: LocalProfile): boolean {
  if (!profile.throttleUntil) return false;
  const until = Date.parse(profile.throttleUntil);
  return !Number.isNaN(until) && until > Date.now();
}

function poolExhausted(profiles: LocalProfile[], profile: LocalProfile): boolean {
  if (!profile.allowanceKnown || !profile.accountAllowanceRef) return false;
  return profiles.some((item) => (
    item.allowanceKnown
    && item.accountAllowanceRef === profile.accountAllowanceRef
    && item.health === "exhausted"
  ));
}

function keyAvailable(profiles: LocalProfile[], profile: LocalProfile): boolean {
  if (!profile.enabled || profile.health === "disabled") return false;
  if (BLOCKING_HEALTH.has(profile.health) || throttleActive(profile) || poolExhausted(profiles, profile)) return false;
  return true;
}

export function selectDispatchAlias(agentDataDir: string): string {
  const profiles = loadProfiles(agentDataDir);
  const apiKeys = profiles
    .filter((profile) => profile.method === "user_api_key")
    .sort((left, right) => left.priority - right.priority || left.alias.localeCompare(right.alias));
  if (apiKeys.length === 0) {
    const cached = profiles.find((profile) => profile.alias === "cached-login" || profile.method === "cached_login");
    if (cached && !keyAvailable(profiles, cached)) throw new Error("profile_unavailable");
    return "cached-login";
  }
  const selected = apiKeys.find((profile) => keyAvailable(profiles, profile));
  if (!selected) throw new Error("profile_unavailable");
  return selected.alias;
}

function requestedDispatchAlias(agentDataDir: string, requested: unknown): string {
  const profiles = loadProfiles(agentDataDir);
  const hasApiKeys = profiles.some((profile) => profile.method === "user_api_key");
  if (typeof requested === "string" && requested !== "") {
    if (requested === "cached-login" && hasApiKeys) {
      return selectDispatchAlias(agentDataDir);
    }
    return requested;
  }
  return selectDispatchAlias(agentDataDir);
}

export function resolveDispatchProfile(options: {
  agentDataDir: string;
  alias?: unknown;
  model?: unknown;
  mode?: unknown;
  speed?: unknown;
  effort?: unknown;
  catalogueRevision?: unknown;
  allowFixture?: boolean;
  budget?: BudgetSnapshot | null;
  billedClass?: string | null;
  sessionTurnCount?: number;
  sessionAgeSeconds?: number;
  env?: NodeJS.ProcessEnv;
}): DispatchDecision {
  const alias = requestedDispatchAlias(options.agentDataDir, options.alias);
  const profiles = loadProfiles(options.agentDataDir);
  const profile = findProfile(options.agentDataDir, alias) ?? profiles.find((item) => item.alias === alias);
  if (!profile) {
    throw new Error("invalid_profile");
  }
  if (!profile.enabled || profile.health === "disabled") {
    throw new Error("profile_disabled");
  }
  if (BLOCKING_HEALTH.has(profile.health) || profile.health === "auth_failed") {
    throw new Error(profile.health === "auth_failed" ? "profile_auth_failed" : "profile_unavailable");
  }
  if (throttleActive(profile) || poolExhausted(profiles, profile)) {
    throw new Error("profile_unavailable");
  }
  const choice = validateLocalSelection({
    model: options.model,
    mode: options.mode,
    speed: options.speed,
    effort: options.effort,
    catalogueRevision: options.catalogueRevision,
    allowFixture: options.allowFixture,
  });
  if (choice.model !== "fixture" && !profileAllowsModel(profile.permittedModels, choice.model)) {
    throw new Error("unsupported_capability");
  }
  assertBudget(options.budget ?? null, options.billedClass ?? "unknown", options.sessionTurnCount, options.sessionAgeSeconds);
  let secret: string | null = null;
  if (profile.method === "user_api_key") {
    secret = loadProfileSecret(options.agentDataDir, profile, options.env);
    if (!secret) {
      throw new Error("missing_local_secret");
    }
  }
  return {
    profile,
    secret,
    identityRef: profile.method === "cached_login" ? "cached-grok-login" : profile.alias,
  };
}

export function assertBudget(
  budget: BudgetSnapshot | null,
  billedClass: string,
  sessionTurnCount?: number,
  sessionAgeSeconds?: number,
): void {
  if (!budget) return;
  if (budget.maxTurns !== null && typeof sessionTurnCount === "number" && sessionTurnCount >= budget.maxTurns) {
    throw new Error("budget_max_turns");
  }
  if (budget.timeCapSeconds !== null && typeof sessionAgeSeconds === "number" && sessionAgeSeconds >= budget.timeCapSeconds) {
    throw new Error("budget_time_cap");
  }
  const precise = budget.requirePreciseDollarCap || budget.hardDollarCap !== null;
  if (precise && billedClass !== "zero" && billedClass !== "reported") {
    throw new Error("budget_data_unavailable");
  }
}

export function commandDispatchAlias(agentDataDir: string, payloadAlias: unknown): string {
  return requestedDispatchAlias(agentDataDir, payloadAlias);
}

export function childCannotChangeProfile(_sessionAlias: string, requested: unknown): void {
  if (typeof requested === "string" && requested !== "" && !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(requested)) {
    throw new Error("invalid_profile");
  }
}
