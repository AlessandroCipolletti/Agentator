import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { injectProfileCredential, sanitizeAgentEnv, resolveGrokExecutable } from "../security/env.js";
import { loadProfileSecret, publicProfiles, saveProfiles, type LocalProfile } from "./store.js";

export type PublishedProfile = {
  alias: string;
  method: LocalProfile["method"];
  maskedIdentifier: string;
  accountAllowanceRef: string | null;
  allowanceKnown: boolean;
  capabilities: { models: string[]; speed: string[]; effort: string[] };
  health: LocalProfile["health"];
  enabled: boolean;
  permittedModels: string[];
  allowFast: boolean;
  allowPaidThirdParty: boolean;
  priority: number;
  policyGroup: string | null;
  lastCheckAt: string | null;
  usage: Record<string, unknown> | null;
  resetAt: string | null;
  remainingQuotaStatus: "unknown";
  blockedReason: string | null;
};

type PlanUsage = {
  usage: Record<string, unknown> | null;
  resetAt: string | null;
  remainingQuotaStatus: "unknown";
  spending: { status: string; notes: string };
  ok: boolean;
};

type RefreshedProfile = LocalProfile & {
  usage: Record<string, unknown> | null;
};

function allowanceRef(userId: string): string {
  return `allowance:${createHash("sha256").update(userId).digest("hex").slice(0, 16)}`;
}

function persistableProfile(profile: RefreshedProfile): LocalProfile {
  const { usage: _usage, ...rest } = profile;
  return rest;
}

function confirmedTimestamp(value: string | null): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function resetDue(resetAt: string | null): boolean {
  const confirmed = confirmedTimestamp(resetAt);
  if (!confirmed) return false;
  return Date.parse(confirmed) <= Date.now();
}

function throttleActive(profile: LocalProfile): boolean {
  if (profile.health !== "throttled" || !profile.throttleUntil) return false;
  const until = Date.parse(profile.throttleUntil);
  return !Number.isNaN(until) && until > Date.now();
}

function applyPlanUsage(profile: RefreshedProfile, plan: PlanUsage): void {
  profile.remainingQuotaStatus = "unknown";
  if (!plan.ok) {
    profile.usage = null;
    return;
  }
  profile.usage = plan.usage;
  const nextReset = confirmedTimestamp(plan.resetAt);
  if (nextReset) {
    profile.resetAt = nextReset;
    return;
  }
  if (plan.resetAt === null) {
    profile.resetAt = null;
  }
}

function applyCheckedHealth(
  profile: RefreshedProfile,
  checked: { health: LocalProfile["health"]; allowanceRef: string | null; allowanceKnown: boolean; blockedReason: string | null },
): void {
  profile.accountAllowanceRef = checked.allowanceRef;
  profile.allowanceKnown = checked.allowanceKnown;
  if (checked.health === "auth_failed" || checked.health === "unavailable") {
    profile.health = checked.health;
    profile.blockedReason = checked.blockedReason;
    return;
  }
  if (profile.health === "exhausted" && !resetDue(profile.resetAt)) {
    profile.blockedReason = profile.blockedReason ?? "quota_exhausted";
    return;
  }
  if (throttleActive(profile)) {
    profile.blockedReason = profile.blockedReason ?? "rate_throttle";
    return;
  }
  profile.health = checked.health;
  profile.blockedReason = checked.blockedReason;
}

function restoreIfResetDue(profile: RefreshedProfile, readyHealth: LocalProfile["health"]): void {
  if (profile.health === "exhausted" && resetDue(profile.resetAt)) {
    profile.health = readyHealth === "auth_failed" || readyHealth === "unavailable" ? readyHealth : "ready";
    profile.blockedReason = profile.health === "ready" ? null : profile.blockedReason;
  }
}

export function inspectCachedLogin(hostEnv: NodeJS.ProcessEnv = process.env): {
  health: LocalProfile["health"];
  allowanceRef: string | null;
  allowanceKnown: boolean;
  blockedReason: string | null;
} {
  try {
    const command = resolveGrokExecutable(hostEnv);
    const raw = execFileSync(command, ["whoami", "--format", "json"], {
      encoding: "utf8",
      env: sanitizeAgentEnv(hostEnv),
      timeout: 10000,
    });
    const parsed = JSON.parse(raw) as { isAuthenticated?: boolean; userInfo?: { userId?: string } };
    if (parsed.isAuthenticated !== true) {
      return { health: "auth_failed", allowanceRef: null, allowanceKnown: false, blockedReason: "auth_failed" };
    }
    const userId = typeof parsed.userInfo?.userId === "string" ? parsed.userInfo.userId : "";
    if (userId === "") {
      return { health: "ready", allowanceRef: null, allowanceKnown: false, blockedReason: null };
    }
    return { health: "ready", allowanceRef: allowanceRef(userId), allowanceKnown: true, blockedReason: null };
  } catch {
    return { health: "unavailable", allowanceRef: null, allowanceKnown: false, blockedReason: "unavailable" };
  }
}

export function inspectUserApiKey(secret: string, hostEnv: NodeJS.ProcessEnv = process.env): {
  health: LocalProfile["health"];
  allowanceRef: string | null;
  allowanceKnown: boolean;
  blockedReason: string | null;
} {
  try {
    const command = resolveGrokExecutable(hostEnv);
    const env = injectProfileCredential(sanitizeAgentEnv(hostEnv), secret);
    const raw = execFileSync(command, ["whoami", "--format", "json"], {
      encoding: "utf8",
      env,
      timeout: 10000,
    });
    const parsed = JSON.parse(raw) as { isAuthenticated?: boolean; userInfo?: { userId?: string } };
    if (parsed.isAuthenticated !== true) {
      return { health: "auth_failed", allowanceRef: null, allowanceKnown: false, blockedReason: "auth_failed" };
    }
    const userId = typeof parsed.userInfo?.userId === "string" ? parsed.userInfo.userId : "";
    if (userId === "") {
      return { health: "ready", allowanceRef: null, allowanceKnown: false, blockedReason: null };
    }
    return { health: "ready", allowanceRef: allowanceRef(userId), allowanceKnown: true, blockedReason: null };
  } catch {
    return { health: "auth_failed", allowanceRef: null, allowanceKnown: false, blockedReason: "auth_failed" };
  }
}

export function inspectPlanUsage(hostEnv: NodeJS.ProcessEnv = process.env, secret: string | null = null): PlanUsage {
  try {
    const command = resolveGrokExecutable(hostEnv);
    const env = injectProfileCredential(sanitizeAgentEnv(hostEnv), secret);
    const raw = execFileSync(command, ["usage", "--json"], {
      encoding: "utf8",
      env,
      timeout: 15000,
    });
    const parsed = JSON.parse(raw) as {
      usedPercent?: number;
      resetsAt?: string;
      payAsYouGo?: { mode?: string; usedCents?: number };
      plan?: string;
      period?: string;
    };
    return {
      usage: {
        plan: parsed.plan ?? null,
        period: parsed.period ?? null,
        usedPercent: typeof parsed.usedPercent === "number" ? parsed.usedPercent : null,
        remainingQuotaStatus: "unknown",
        billedAmount: null,
        billedClass: "unknown",
        source: "grok-usage-json",
      },
      resetAt: confirmedTimestamp(typeof parsed.resetsAt === "string" ? parsed.resetsAt : null),
      remainingQuotaStatus: "unknown",
      spending: {
        status: "observed_usage_json",
        notes: `payAsYouGo.mode ${parsed.payAsYouGo?.mode ?? "unknown"}; usedCents ${parsed.payAsYouGo?.usedCents ?? "unknown"}. Auto Top-up dashboard confirmation was not run. Remaining quota stays unknown.`,
      },
      ok: true,
    };
  } catch {
    return {
      usage: null,
      resetAt: null,
      remainingQuotaStatus: "unknown",
      spending: {
        status: "unverified",
        notes: "Provider usage metadata was unavailable. Remaining quota stays unknown. Auto Top-up dashboard confirmation was not run.",
      },
      ok: false,
    };
  }
}

export function refreshLocalHealth(agentDataDir: string, hostEnv: NodeJS.ProcessEnv = process.env): RefreshedProfile[] {
  const profiles = publicProfiles(agentDataDir).map((profile) => ({ ...profile, usage: null as Record<string, unknown> | null }));
  const cached = inspectCachedLogin(hostEnv);
  const cachedPlan = inspectPlanUsage(hostEnv);
  const now = new Date().toISOString();
  for (const profile of profiles) {
    profile.lastCheckAt = now;
    profile.remainingQuotaStatus = "unknown";
    if (!profile.enabled) {
      profile.health = "disabled";
      profile.blockedReason = "disabled";
      profile.usage = null;
      continue;
    }
    if (profile.method === "cached_login") {
      applyCheckedHealth(profile, cached);
      applyPlanUsage(profile, cachedPlan);
      restoreIfResetDue(profile, cached.health);
      continue;
    }
    const secret = loadProfileSecret(agentDataDir, profile, hostEnv);
    if (!secret) {
      profile.health = "unavailable";
      profile.accountAllowanceRef = null;
      profile.allowanceKnown = false;
      profile.blockedReason = "missing_local_secret";
      profile.usage = null;
      continue;
    }
    if (hostEnv.AGENTATOR_CREDENTIAL_PROBE === "0") {
      profile.health = "unknown";
      profile.accountAllowanceRef = null;
      profile.allowanceKnown = false;
      profile.blockedReason = null;
      profile.usage = null;
      continue;
    }
    const checked = inspectUserApiKey(secret, hostEnv);
    applyCheckedHealth(profile, checked);
    applyPlanUsage(profile, inspectPlanUsage(hostEnv, secret));
    restoreIfResetDue(profile, checked.health);
  }
  saveProfiles(agentDataDir, profiles.map(persistableProfile));
  return profiles;
}

export function publishPayload(agentDataDir: string, hostEnv: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const profiles = refreshLocalHealth(agentDataDir, hostEnv);
  const plan = inspectPlanUsage(hostEnv);
  return {
    profiles: profiles.map((profile) => ({
      alias: profile.alias,
      method: profile.method,
      maskedIdentifier: profile.maskedIdentifier,
      accountAllowanceRef: profile.allowanceKnown ? profile.accountAllowanceRef : null,
      allowanceKnown: profile.allowanceKnown,
      capabilities: {
        models: profile.permittedModels,
        speed: ["standard", "fast"],
        effort: ["low", "medium", "high", "xhigh"],
      },
      health: profile.health,
      enabled: profile.enabled,
      permittedModels: profile.permittedModels,
      allowFast: profile.allowFast,
      allowPaidThirdParty: profile.allowPaidThirdParty,
      priority: profile.priority,
      policyGroup: profile.policyGroup,
      lastCheckAt: profile.lastCheckAt,
      usage: profile.usage,
      resetAt: profile.resetAt,
      remainingQuotaStatus: "unknown",
      blockedReason: profile.blockedReason,
    })),
    providerSpendingPolicy: plan.spending,
  };
}
