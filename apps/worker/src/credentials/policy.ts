import { validateLocalSelection } from "../provider/catalogue.js";
import { findProfile, loadProfileSecret, type LocalProfile } from "./store.js";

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
  const alias = typeof options.alias === "string" && options.alias !== "" ? options.alias : "cached-login";
  const profile = findProfile(options.agentDataDir, alias);
  if (!profile) {
    throw new Error("invalid_profile");
  }
  if (!profile.enabled || profile.health === "disabled") {
    throw new Error("profile_disabled");
  }
  if (BLOCKING_HEALTH.has(profile.health) || profile.health === "auth_failed") {
    throw new Error(profile.health === "auth_failed" ? "profile_auth_failed" : "profile_unavailable");
  }
  const choice = validateLocalSelection({
    model: options.model,
    mode: options.mode,
    speed: options.speed,
    effort: options.effort,
    catalogueRevision: options.catalogueRevision,
    allowFixture: options.allowFixture,
  });
  if (choice.model !== "fixture" && !profile.permittedModels.includes(choice.model)) {
    throw new Error("unsupported_capability");
  }
  if (choice.speed !== "standard" && !profile.allowFast) {
    throw new Error("unsupported_capability");
  }
  if (typeof options.effort === "string" && options.effort.trim() !== "") {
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

export function childCannotChangeProfile(sessionAlias: string, requested: unknown): void {
  if (typeof requested === "string" && requested !== "" && requested !== sessionAlias) {
    throw new Error("profile_scope");
  }
}
