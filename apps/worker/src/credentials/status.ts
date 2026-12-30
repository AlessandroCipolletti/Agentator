import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { sanitizeAgentEnv, resolveGrokExecutable } from "../security/env.js";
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

function allowanceRef(userId: string): string {
  return `allowance:${createHash("sha256").update(userId).digest("hex").slice(0, 16)}`;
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
    const env = sanitizeAgentEnv(hostEnv);
    env.CURSOR_API_KEY = secret;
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

export function inspectPlanUsage(hostEnv: NodeJS.ProcessEnv = process.env): {
  usage: Record<string, unknown> | null;
  resetAt: string | null;
  remainingQuotaStatus: "unknown";
  spending: { status: string; notes: string };
} {
  try {
    const command = resolveGrokExecutable(hostEnv);
    const raw = execFileSync(command, ["usage", "--json"], {
      encoding: "utf8",
      env: sanitizeAgentEnv(hostEnv),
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
      resetAt: typeof parsed.resetsAt === "string" ? parsed.resetsAt : null,
      remainingQuotaStatus: "unknown",
      spending: {
        status: "observed_usage_json",
        notes: `payAsYouGo.mode ${parsed.payAsYouGo?.mode ?? "unknown"}; usedCents ${parsed.payAsYouGo?.usedCents ?? "unknown"}. Auto Top-up dashboard confirmation was not run. Remaining quota stays unknown.`,
      },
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
    };
  }
}

export function refreshLocalHealth(agentDataDir: string, hostEnv: NodeJS.ProcessEnv = process.env): LocalProfile[] {
  const profiles = publicProfiles(agentDataDir);
  const cached = inspectCachedLogin(hostEnv);
  const plan = inspectPlanUsage(hostEnv);
  const now = new Date().toISOString();
  for (const profile of profiles) {
    profile.lastCheckAt = now;
    profile.remainingQuotaStatus = "unknown";
    profile.resetAt = plan.resetAt;
    if (!profile.enabled) {
      profile.health = "disabled";
      profile.blockedReason = "disabled";
      continue;
    }
    if (profile.method === "cached_login") {
      profile.health = cached.health;
      profile.accountAllowanceRef = cached.allowanceRef;
      profile.allowanceKnown = cached.allowanceKnown;
      profile.blockedReason = cached.blockedReason;
      continue;
    }
    const secret = loadProfileSecret(agentDataDir, profile, hostEnv);
    if (!secret) {
      profile.health = "unavailable";
      profile.accountAllowanceRef = null;
      profile.allowanceKnown = false;
      profile.blockedReason = "missing_local_secret";
      continue;
    }
    if (hostEnv.AGENTATOR_CREDENTIAL_PROBE === "0") {
      profile.health = "unknown";
      profile.accountAllowanceRef = null;
      profile.allowanceKnown = false;
      profile.blockedReason = null;
      continue;
    }
    const checked = inspectUserApiKey(secret, hostEnv);
    profile.health = checked.health;
    profile.accountAllowanceRef = checked.allowanceRef;
    profile.allowanceKnown = checked.allowanceKnown;
    profile.blockedReason = checked.blockedReason;
  }
  saveProfiles(agentDataDir, profiles);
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
      usage: plan.usage,
      resetAt: profile.resetAt,
      remainingQuotaStatus: "unknown",
      blockedReason: profile.blockedReason,
    })),
    providerSpendingPolicy: plan.spending,
  };
}
