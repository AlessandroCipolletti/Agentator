import { useCallback, useEffect, useState } from "react";
import type { CredentialProfile, CredentialsData } from "@agentator/contracts";
import { fetchCredentials, patchCredentialBudget, patchCredentialPolicy, queueCredentialManage } from "../../api/client";

const VERIFIED_MODELS = ["grok-4.7", "grok-4.6"];

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function tokenLine(tokens: CredentialsData["usage"]["tokens"] | undefined): string {
  if (!tokens) return "Token totals: unknown";
  return `Tokens: input ${tokens.inputTokens}, output ${tokens.outputTokens}, cache ${tokens.cacheReadTokens}, reasoning ${tokens.reasoningTokens}, total ${tokens.totalTokens}`;
}

export function CredentialsPanel() {
  const [data, setData] = useState<CredentialsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [maxTurns, setMaxTurns] = useState("");
  const [timeCap, setTimeCap] = useState("");
  const [parallel, setParallel] = useState("3");
  const [hardCap, setHardCap] = useState("");
  const [requirePrecise, setRequirePrecise] = useState(false);
  const [manageAlias, setManageAlias] = useState("cached-login");
  const [manageAction, setManageAction] = useState("add");
  const [dashboardConfirmed, setDashboardConfirmed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const next = await fetchCredentials();
      setData(next);
      setMaxTurns(next.budget.maxTurns == null ? "" : String(next.budget.maxTurns));
      setTimeCap(next.budget.timeCapSeconds == null ? "" : String(next.budget.timeCapSeconds));
      setParallel(String(next.budget.maxParallelSessions));
      setHardCap(next.budget.hardDollarCap == null ? "" : String(next.budget.hardDollarCap));
      setRequirePrecise(next.budget.requirePreciseDollarCap);
      setDashboardConfirmed(next.budget.providerSpendingPolicy === "dashboard_confirmed");
      setError(null);
    } catch {
      setError("Credential metadata is unavailable.");
    }
  }, []);

  useEffect(() => {
    void reload();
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
      await reload();
    } catch {
      setError("Budget settings were rejected.");
    }
  }

  async function savePolicy(profile: CredentialProfile, patch: Record<string, unknown>) {
    try {
      await patchCredentialPolicy(profile.id, { expectedRevision: profile.revision, ...patch });
      await reload();
    } catch {
      setError("Profile policy was rejected.");
    }
  }

  async function queueManage() {
    try {
      await queueCredentialManage({ alias: manageAlias.trim(), action: manageAction });
      await reload();
    } catch {
      setError("The local credential-management request was rejected.");
    }
  }

  return (
    <section className="stack">
      <h2>Credential profiles</h2>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <p>{data?.localManage ?? "Add, replace, or remove secrets on the Mac with pnpm credentials:add."}</p>
      <p>Setup is CLI-only. The remote Settings page never accepts a raw key.</p>
      <p>Remote policy changes are applied on the Mac at the next worker heartbeat. Secret add, replace, and remove stay local CLI operations.</p>
      {data?.blockedReason ? <p>Blocked reason: {data.blockedReason}</p> : <p>Blocked reason: none</p>}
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
      <h3>Allowances</h3>
      {(data?.allowances.knownPools ?? []).length === 0 ? <p>No verified shared allowance pool yet.</p> : null}
      <ul>
        {(data?.allowances.knownPools ?? []).map((pool) => (
          <li key={pool.accountAllowanceRef}>
            {pool.accountAllowanceRef}: {pool.aliases.join(", ")}
            {pool.shared ? " · shared pool" : " · single profile"}
          </li>
        ))}
      </ul>
      {(data?.allowances.unknownIdentityAliases ?? []).length > 0 ? (
        <p>
          Unknown identity aliases: {(data?.allowances.unknownIdentityAliases ?? []).join(", ")}.
          {data?.allowances.unknownIdentityIsNotAFreshPool ? " Unknown identity is not treated as a fresh pool." : ""}
        </p>
      ) : null}
      <ul>
        {(data?.items ?? []).map((profile) => (
          <li key={profile.id}>
            <strong>{profile.alias}</strong> · {profile.maskedIdentifier} · {profile.method} · {profile.health}
            {profile.allowanceKnown ? ` · allowance ${profile.accountAllowanceRef}` : " · allowance unknown"}
            {` · last check ${formatWhen(profile.lastCheckAt)}`}
            {` · remaining quota ${profile.remainingQuotaStatus}`}
            {profile.resetAt ? ` · reset estimate ${formatWhen(profile.resetAt)}` : " · reset estimate unknown"}
            {profile.blockedReason ? ` · blocked ${profile.blockedReason}` : ""}
            {profile.usage ? ` · last usage ${JSON.stringify(profile.usage)}` : " · last usage unknown"}
            <div>
              <button type="button" onClick={() => void savePolicy(profile, { enabled: !profile.enabled })}>
                {profile.enabled ? "Disable" : "Enable"}
              </button>
            </div>
            <fieldset>
              <legend>Permitted models</legend>
              {VERIFIED_MODELS.map((model) => (
                <label key={model}>
                  <input
                    type="checkbox"
                    checked={profile.permittedModels.includes(model)}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...profile.permittedModels, model]
                        : profile.permittedModels.filter((item) => item !== model);
                      void savePolicy(profile, { permittedModels: next });
                    }}
                  />
                  {model}
                </label>
              ))}
            </fieldset>
            <label>
              Priority
              <input
                defaultValue={String(profile.priority)}
                onBlur={(event) => {
                  const priority = Number(event.target.value);
                  if (Number.isFinite(priority) && priority !== profile.priority) {
                    void savePolicy(profile, { priority });
                  }
                }}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={profile.permitFailover === true}
                onChange={(event) => void savePolicy(profile, { permitFailover: event.target.checked })}
              />
              Permit failover among authorized profiles in this policy group
            </label>
            <label>
              <input
                type="checkbox"
                checked={profile.retryOnConfirmedReset === true}
                onChange={(event) => void savePolicy(profile, { retryOnConfirmedReset: event.target.checked })}
              />
              Retry automatically only after a confirmed quota reset
            </label>
            <p>Cross-account quota aggregation stays blocked. A second key on the same allowance is not spare capacity.</p>
            <label>
              Policy group
              <input
                defaultValue={profile.policyGroup ?? ""}
                onBlur={(event) => {
                  const policyGroup = event.target.value.trim();
                  if (policyGroup !== (profile.policyGroup ?? "")) {
                    void savePolicy(profile, { policyGroup: policyGroup === "" ? null : policyGroup });
                  }
                }}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={profile.allowFast}
                onChange={(event) => {
                  if (event.target.checked && !window.confirm("Fast routing can cost more. Enable it only if you accept the extra cost.")) {
                    event.target.checked = false;
                    return;
                  }
                  void savePolicy(profile, {
                    allowFast: event.target.checked,
                    allowPaidThirdParty: profile.allowPaidThirdParty,
                    costWarningAccepted: event.target.checked || profile.allowPaidThirdParty,
                  });
                }}
              />
              Allow fast routing
            </label>
            <label>
              <input
                type="checkbox"
                checked={profile.allowPaidThirdParty}
                onChange={(event) => {
                  if (event.target.checked && !window.confirm("Paid third-party models can cost more. Enable them only if you accept the extra cost.")) {
                    event.target.checked = false;
                    return;
                  }
                  void savePolicy(profile, {
                    allowFast: profile.allowFast,
                    allowPaidThirdParty: event.target.checked,
                    costWarningAccepted: event.target.checked || profile.allowFast,
                  });
                }}
              />
              Allow paid third-party models
            </label>
            <p>Fast and paid third-party routing stay off unless you enable them with this cost warning. Unsupported options return a capability error and are never substituted.</p>
          </li>
        ))}
      </ul>
      {(data?.items.length ?? 0) === 0 ? <p>No registered profiles yet. Start the worker so it can publish aliases.</p> : null}
      <h3>Queue a local credential request</h3>
      <p>This queues an alias and action for the Mac worker. It never collects a secret.</p>
      <label>
        Alias
        <input value={manageAlias} onChange={(event) => setManageAlias(event.target.value)} />
      </label>
      <label>
        Action
        <select value={manageAction} onChange={(event) => setManageAction(event.target.value)}>
          <option value="add">Add</option>
          <option value="replace">Replace</option>
          <option value="remove">Remove</option>
        </select>
      </label>
      <button type="button" onClick={() => void queueManage()}>
        Queue local request
      </button>
      <ul>
        {(data?.manageRequests ?? []).map((request) => (
          <li key={request.id}>
            Pending {request.action} for {request.alias}
          </li>
        ))}
      </ul>
      <h3>Budgets and concurrency</h3>
      <label>
        Maximum turns
        <input value={maxTurns} onChange={(event) => setMaxTurns(event.target.value)} />
      </label>
      <label>
        Time cap seconds
        <input value={timeCap} onChange={(event) => setTimeCap(event.target.value)} />
      </label>
      <label>
        Maximum parallel sessions
        <input value={parallel} onChange={(event) => setParallel(event.target.value)} />
      </label>
      <label>
        Hard dollar cap
        <input value={hardCap} onChange={(event) => setHardCap(event.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={requirePrecise} onChange={(event) => setRequirePrecise(event.target.checked)} />
        Require a precise dollar cap
      </label>
      <label>
        <input
          type="checkbox"
          checked={dashboardConfirmed}
          onChange={(event) => setDashboardConfirmed(event.target.checked)}
        />
        I confirmed provider-side no-overage settings on the official dashboard
      </label>
      <p>If a precise cap is required and billed usage is unknown, dispatch fails closed. Application limits supplement provider-side controls.</p>
      <button type="button" onClick={() => void saveBudget()}>
        Save budget settings
      </button>
    </section>
  );
}
