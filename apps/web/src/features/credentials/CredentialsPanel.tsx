import { useCallback, useEffect, useState } from "react";
import type { CredentialProfile, CredentialsData } from "@agentator/contracts";
import { fetchCredentials, patchCredentialBudget, patchCredentialPolicy } from "../../api/client";
import { formatDateTime } from "../../formatDate";

const REASON_LABELS: Record<string, string> = {
  quota_exhausted: "Exhausted",
  rate_throttle: "Throttled",
  auth_failure: "Sign-in failed",
  auth_failed: "Sign-in failed",
  billing_disabled: "Billing disabled",
  account_restriction: "Unavailable",
  user_budget_stop: "Budget stop",
  disabled: "Disabled",
  unavailable: "Unavailable",
};

function tokenLine(tokens: CredentialsData["usage"]["tokens"] | undefined): string {
  if (!tokens) return "Token totals: unknown";
  return `Tokens: input ${tokens.inputTokens}, output ${tokens.outputTokens}, cache ${tokens.cacheReadTokens}, reasoning ${tokens.reasoningTokens}, total ${tokens.totalTokens}`;
}

function availabilityLabel(profile: CredentialProfile): string {
  if (!profile.enabled || profile.health === "disabled") return "Disabled";
  if (profile.health === "exhausted" || profile.remainingQuotaStatus === "exhausted") return "Exhausted";
  if (profile.health === "throttled") return "Throttled";
  if (profile.health === "auth_failed") return "Sign-in failed";
  if (profile.health === "unavailable") return "Unavailable";
  if (profile.blockedReason) return REASON_LABELS[profile.blockedReason] ?? profile.blockedReason;
  if (profile.health === "ok" || profile.health === "available" || profile.health === "healthy" || profile.health === "ready") return "Available";
  if (profile.health === "unknown" || !profile.health) return "Unknown";
  return profile.health;
}

function availabilityClass(profile: CredentialProfile): string {
  if (!profile.enabled || profile.health === "disabled" || profile.health === "auth_failed" || profile.health === "unavailable") return "pill err";
  if (profile.health === "exhausted" || profile.remainingQuotaStatus === "exhausted" || profile.health === "throttled" || profile.health === "quota") return "pill warn";
  if (profile.health === "ok" || profile.health === "available" || profile.health === "healthy" || profile.health === "ready") return "pill ok";
  return "pill";
}

function apiKeys(data: CredentialsData | null): CredentialProfile[] {
  return (data?.items ?? [])
    .filter((profile) => profile.method === "user_api_key")
    .sort((left, right) => left.priority - right.priority || left.alias.localeCompare(right.alias));
}

export function CredentialsPanel() {
  const [data, setData] = useState<CredentialsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [maxTurns, setMaxTurns] = useState("");
  const [timeCap, setTimeCap] = useState("");
  const [parallel, setParallel] = useState("3");
  const [hardCap, setHardCap] = useState("");
  const [requirePrecise, setRequirePrecise] = useState(false);
  const [dashboardConfirmed, setDashboardConfirmed] = useState(false);
  const [budgetDirty, setBudgetDirty] = useState(false);
  const [priorityDrafts, setPriorityDrafts] = useState<Record<string, string>>({});

  const applyBudget = useCallback((next: CredentialsData) => {
    setMaxTurns(next.budget.maxTurns == null ? "" : String(next.budget.maxTurns));
    setTimeCap(next.budget.timeCapSeconds == null ? "" : String(next.budget.timeCapSeconds));
    setParallel(String(next.budget.maxParallelSessions));
    setHardCap(next.budget.hardDollarCap == null ? "" : String(next.budget.hardDollarCap));
    setRequirePrecise(next.budget.requirePreciseDollarCap);
    setDashboardConfirmed(next.budget.providerSpendingPolicy === "dashboard_confirmed");
    setBudgetDirty(false);
  }, []);

  const reload = useCallback(async (refreshBudget: boolean, clearError = true) => {
    try {
      const next = await fetchCredentials();
      setData(next);
      if (refreshBudget) applyBudget(next);
      if (clearError) setError(null);
    } catch {
      setError("API key metadata is unavailable.");
    }
  }, [applyBudget]);

  useEffect(() => {
    void reload(true);
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload(false, false);
    }, 2500);
    const onVisible = () => {
      if (!document.hidden) void reload(false, false);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);

  async function saveBudget() {
    if (!data) return;
    try {
      await patchCredentialBudget({
        expectedRevision: data.budget.revision,
        maxTurns: maxTurns === "" ? null : Number(maxTurns),
        timeCapSeconds: timeCap === "" ? null : Number(timeCap),
        maxParallelSessions: Number(parallel),
        hardDollarCap: hardCap === "" ? null : Number(hardCap),
        requirePreciseDollarCap: requirePrecise,
        providerSpendingPolicy: dashboardConfirmed ? "dashboard_confirmed" : data.budget.providerSpendingPolicy,
      });
      await reload(true);
    } catch {
      setError("Budget settings were rejected.");
    }
  }

  async function savePriority(profile: CredentialProfile, raw: string) {
    const priority = Number(raw);
    if (!Number.isInteger(priority) || priority < 1 || priority > 1000) {
      setPriorityDrafts((current) => {
        const next = { ...current };
        delete next[profile.id];
        return next;
      });
      setError("Priority must be a whole number from 1 to 1000.");
      await reload(false, false);
      return;
    }
    if (priority === profile.priority) {
      setPriorityDrafts((current) => {
        const next = { ...current };
        delete next[profile.id];
        return next;
      });
      return;
    }
    try {
      await patchCredentialPolicy(profile.id, { expectedRevision: profile.revision, priority });
      setPriorityDrafts((current) => {
        const next = { ...current };
        delete next[profile.id];
        return next;
      });
      await reload(false);
    } catch {
      setError("Priority could not be updated.");
      await reload(false, false);
    }
  }

  const keys = apiKeys(data);
  const loaded = data !== null;

  return (
    <section className="stack settings-stack">
      <div className="settings-section-head">
        <h2>API keys</h2>
      </div>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <p className="notice">
        Secrets stay on the Mac. Add, replace, or remove a key with <code>pnpm credentials:add</code>,{" "}
        <code>pnpm credentials:replace</code>, <code>pnpm credentials:remove</code>, and <code>pnpm credentials:list</code>.
        The remote Settings page never accepts a raw key.
      </p>
      <p className="muted-copy">
        Lower priority numbers are used first. Dispatch always takes the highest-priority key that is still available.
      </p>
      {!loaded ? <p>Loading API keys…</p> : null}
      {loaded && keys.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Masked identifier</th>
                <th>Priority</th>
                <th>Availability</th>
                <th>Reset time</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((profile) => (
                <tr key={profile.id}>
                  <td>{profile.alias}</td>
                  <td>{profile.maskedIdentifier}</td>
                  <td>
                    <input
                      className="priority-input"
                      type="number"
                      min={1}
                      max={1000}
                      aria-label={`Priority for ${profile.alias}`}
                      value={priorityDrafts[profile.id] ?? String(profile.priority)}
                      onChange={(event) => {
                        const value = event.target.value;
                        setPriorityDrafts((current) => ({ ...current, [profile.id]: value }));
                      }}
                      onBlur={(event) => void savePriority(profile, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.currentTarget.blur();
                        }
                      }}
                    />
                  </td>
                  <td>
                    <span className={availabilityClass(profile)}>{availabilityLabel(profile)}</span>
                  </td>
                  <td>{profile.resetAt ? formatDateTime(profile.resetAt) : "Not recorded"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {loaded && keys.length === 0 ? (
        <p>No API keys yet. Add one on the Mac with pnpm credentials:add. Until then, Agentator uses the cached Grok login.</p>
      ) : null}
      <section className="settings-card">
        <h3>Budgets and concurrency</h3>
        <p>
          Remaining quota: {data?.usage.remainingQuotaStatus ?? "unknown"}
          {data?.usage.latestBilledClass ? `. Latest billed class: ${data.usage.latestBilledClass}` : ""}
          {data?.usage.latestBilledAmount == null ? ". Billed amount: unknown" : `. Billed amount: ${data.usage.latestBilledAmount}`}
        </p>
        <p>{tokenLine(data?.usage.tokens)}</p>
        <p>
          Official usage dashboard:{" "}
          <a href={data?.officialDashboardUrl ?? "https://grok.com/dashboard/billing"} rel="noreferrer">
            {data?.officialDashboardUrl ?? "https://grok.com/dashboard/billing"}
          </a>
        </p>
        <p>Provider-side spending policy: {data?.budget.providerSpendingPolicy ?? "unverified"}</p>
        {data?.budget.providerSpendingNotes ? <p>{data.budget.providerSpendingNotes}</p> : null}
        <label>
          Maximum turns
          <input
            value={maxTurns}
            onChange={(event) => {
              setBudgetDirty(true);
              setMaxTurns(event.target.value);
            }}
          />
        </label>
        <label>
          Time cap seconds
          <input
            value={timeCap}
            onChange={(event) => {
              setBudgetDirty(true);
              setTimeCap(event.target.value);
            }}
          />
        </label>
        <label>
          Maximum parallel sessions
          <input
            value={parallel}
            onChange={(event) => {
              setBudgetDirty(true);
              setParallel(event.target.value);
            }}
          />
        </label>
        <label>
          Hard dollar cap
          <input
            value={hardCap}
            onChange={(event) => {
              setBudgetDirty(true);
              setHardCap(event.target.value);
            }}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={requirePrecise}
            onChange={(event) => {
              setBudgetDirty(true);
              setRequirePrecise(event.target.checked);
            }}
          />
          Require a precise dollar cap
        </label>
        <label>
          <input
            type="checkbox"
            checked={dashboardConfirmed}
            onChange={(event) => {
              setBudgetDirty(true);
              setDashboardConfirmed(event.target.checked);
            }}
          />
          I confirmed provider-side no-overage settings on the official dashboard
        </label>
        <p>If a precise cap is required and billed usage is unknown, dispatch fails closed. Application limits supplement provider-side controls.</p>
        <button type="button" onClick={() => void saveBudget()} disabled={!data || !budgetDirty}>
          Save budget settings
        </button>
      </section>
    </section>
  );
}
