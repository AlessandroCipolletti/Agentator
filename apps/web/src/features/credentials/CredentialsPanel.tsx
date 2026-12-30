import { useCallback, useEffect, useState } from "react";
import type { CapabilityCatalogue, CredentialProfile, CredentialsData } from "@agentator/contracts";
import { fetchCapabilities, fetchCredentials, patchCredentialBudget, patchCredentialPolicy, queueCredentialManage } from "../../api/client";

const VERIFIED_MODELS = ["grok-4.7", "grok-4.6", "composer-2.5"];
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const AUTH_TYPES = [
  { id: "cached_login", label: "Cached Grok login" },
  { id: "user_api_key", label: "Supported Grok user API profile" },
] as const;

function formatWhen(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function tokenLine(tokens: CredentialsData["usage"]["tokens"] | undefined): string {
  if (!tokens) return "Token totals: unknown";
  return `Tokens: input ${tokens.inputTokens}, output ${tokens.outputTokens}, cache ${tokens.cacheReadTokens}, reasoning ${tokens.reasoningTokens}, total ${tokens.totalTokens}`;
}

function availabilityLabel(profile: CredentialProfile): string {
  if (!profile.enabled) return "Disabled";
  if (profile.blockedReason) return profile.blockedReason;
  if (profile.remainingQuotaStatus === "exhausted") return "Quota reached";
  if (profile.health === "ok" || profile.health === "available" || profile.health === "healthy" || profile.health === "ready") return "Available";
  return profile.health || "unknown";
}

function availabilityClass(profile: CredentialProfile): string {
  if (!profile.enabled || profile.blockedReason) return "pill err";
  if (profile.remainingQuotaStatus === "exhausted" || profile.health === "quota") return "pill warn";
  if (profile.health === "ok" || profile.health === "available" || profile.health === "healthy" || profile.health === "ready") return "pill ok";
  return "pill";
}

function usageLabel(profile: CredentialProfile): string {
  if (profile.usage && typeof profile.usage === "object") {
    const recorded = Object.entries(profile.usage)
      .filter(([key, value]) => key !== "percent" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
      .map(([key, value]) => `${key} ${String(value)}`);
    if (recorded.length > 0) {
      return `${profile.remainingQuotaStatus}; ${recorded.join(", ")}`;
    }
  }
  return profile.remainingQuotaStatus || "unknown";
}

export function CredentialsPanel() {
  const [data, setData] = useState<CredentialsData | null>(null);
  const [catalogue, setCatalogue] = useState<CapabilityCatalogue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [maxTurns, setMaxTurns] = useState("");
  const [timeCap, setTimeCap] = useState("");
  const [parallel, setParallel] = useState("3");
  const [hardCap, setHardCap] = useState("");
  const [requirePrecise, setRequirePrecise] = useState(false);
  const [manageAlias, setManageAlias] = useState("cached-login");
  const [manageAction, setManageAction] = useState("add");
  const [dashboardConfirmed, setDashboardConfirmed] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalAlias, setModalAlias] = useState("");
  const [modalAuthType, setModalAuthType] = useState<(typeof AUTH_TYPES)[number]["id"]>("cached_login");
  const [modalPriority, setModalPriority] = useState("1");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingPriority, setPendingPriority] = useState<{ alias: string; priority: number } | null>(null);

  const reload = useCallback(async () => {
    try {
      const [next, nextCatalogue] = await Promise.all([fetchCredentials(), fetchCapabilities().catch(() => null)]);
      setData(next);
      setCatalogue(nextCatalogue);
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

  useEffect(() => {
    if (!pendingPriority) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [pendingPriority, reload]);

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

  useEffect(() => {
    if (!pendingPriority || !data) return;
    const profile = data.items.find((item) => item.alias === pendingPriority.alias);
    if (!profile) return;
    if (profile.priority === pendingPriority.priority) {
      setPendingPriority(null);
      return;
    }
    void patchCredentialPolicy(profile.id, { expectedRevision: profile.revision, priority: pendingPriority.priority })
      .then(() => {
        setPendingPriority(null);
        return reload();
      })
      .catch(() => setError("The published alias is ready, but priority could not be applied yet."));
  }, [data, pendingPriority, reload]);

  async function queueManage(alias = manageAlias, action = manageAction, priority?: number) {
    const nextAlias = alias.trim();
    if (!ALIAS_PATTERN.test(nextAlias)) {
      setError("Alias must start with a letter or number and use only lowercase letters, numbers, dots, underscores, or hyphens.");
      return;
    }
    try {
      await queueCredentialManage({ alias: nextAlias, action });
      if (action === "add" && priority != null && Number.isFinite(priority)) {
        setPendingPriority({ alias: nextAlias, priority });
      }
      setModalOpen(false);
      await reload();
    } catch {
      setError("The local credential-management request was rejected.");
    }
  }

  async function setFailoverAll(enabled: boolean) {
    if (!data) return;
    try {
      for (const profile of data.items) {
        if ((profile.permitFailover === true) !== enabled) {
          await patchCredentialPolicy(profile.id, { expectedRevision: profile.revision, permitFailover: enabled });
        }
      }
      await reload();
    } catch {
      setError("Automatic switching could not be updated.");
      await reload();
    }
  }

  const failoverEnabled = (data?.items ?? []).some((profile) => profile.permitFailover === true);
  const fastEnabled = (data?.items ?? []).some((profile) => profile.allowFast);
  const paidEnabled = (data?.items ?? []).some((profile) => profile.allowPaidThirdParty) || data?.budget.hardDollarCap != null;

  return (
    <section className="stack settings-stack">
      <div className="settings-section-head">
        <h2>Credentials & budgets</h2>
        <button type="button" className="btn-primary" onClick={() => setModalOpen(true)}>
          Add local profile
        </button>
      </div>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <p className="notice">Secrets stay on the Mac. This interface stores aliases, status and usage metadata only.</p>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Priority / alias</th>
              <th>Availability</th>
              <th>Usage</th>
              <th>Policy</th>
            </tr>
          </thead>
          <tbody>
            {(data?.items ?? []).map((profile) => (
              <tr key={profile.id}>
                <td>
                  {profile.priority} · {profile.alias}
                  <p className="muted-copy">
                    {profile.maskedIdentifier} · {profile.method}
                    {profile.allowanceKnown ? ` · allowance ${profile.accountAllowanceRef}` : " · allowance unknown"}
                    {` · last check ${formatWhen(profile.lastCheckAt)}`}
                  </p>
                </td>
                <td>
                  <span className={availabilityClass(profile)}>{availabilityLabel(profile)}</span>
                </td>
                <td>
                  {usageLabel(profile)}
                  {profile.resetAt ? ` · reset estimate ${formatWhen(profile.resetAt)}` : " · reset estimate unknown"}
                </td>
                <td>
                  <button type="button" onClick={() => setExpandedId(expandedId === profile.id ? null : profile.id)}>
                    {expandedId === profile.id ? "Hide policy" : "Edit policy"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(data?.items.length ?? 0) === 0 ? <p>No registered profiles yet. Start the worker so it can publish aliases.</p> : null}
      {(data?.items ?? [])
        .filter((profile) => expandedId === profile.id)
        .map((profile) => (
          <div key={`${profile.id}-policy`} className="settings-card">
            <h3>{profile.alias} policy</h3>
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
          </div>
        ))}
      <div className="settings-card">
        <h3>Allocation</h3>
        <label className="settings-toggle">
          <span>
            <strong>Automatic credential switching</strong>
            <em>Use another eligible authorized profile when quota is exhausted. Failover stays a per-profile policy.</em>
          </span>
          <input
            type="checkbox"
            checked={failoverEnabled}
            disabled={(data?.items.length ?? 0) === 0}
            onChange={(event) => void setFailoverAll(event.target.checked)}
          />
        </label>
        <div className="settings-row">
          <div>
            <strong>Default model</strong>
            <p className="muted-copy">Applied to new sessions from the verified catalogue.</p>
          </div>
          <span className="pill">{catalogue?.defaultModel ?? "grok-4.7"}</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Fast mode</strong>
            <p className="muted-copy">Disabled by default to conserve usage. Enable it on a profile only with the cost warning.</p>
          </div>
          <span className={fastEnabled ? "pill warn" : "pill"}>{fastEnabled ? "Enabled on a profile" : "Disabled"}</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Additional paid usage</strong>
            <p className="muted-copy">Pause before exceeding the configured budget. Paid third-party models stay off unless a profile enables them.</p>
          </div>
          <span className={paidEnabled ? "pill warn" : "pill"}>{paidEnabled ? "Budget or paid models set" : "Disabled"}</span>
        </div>
      </div>
      <details className="settings-card">
        <summary>Credential details, allowances, and budgets</summary>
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
      </details>
      {modalOpen ? (
        <div className="modal-backdrop" role="presentation" onClick={() => setModalOpen(false)}>
          <div
            className="modal workflow-modal"
            role="dialog"
            aria-labelledby="add-credential-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="workflow-modal-head">
              <div>
                <h2 id="add-credential-title">Add local credential profile</h2>
                <p className="muted-copy">Configure an authorized credential on your Mac.</p>
              </div>
              <button type="button" onClick={() => setModalOpen(false)} aria-label="Close">
                Close
              </button>
            </div>
            <label>
              Profile alias
              <input value={modalAlias} onChange={(event) => setModalAlias(event.target.value)} />
            </label>
            <label>
              Authentication type
              <select value={modalAuthType} onChange={(event) => setModalAuthType(event.target.value as (typeof AUTH_TYPES)[number]["id"])}>
                {AUTH_TYPES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <p className="notice">Complete secret entry on the local Mac. The hosted interface never receives raw credentials.</p>
            <label>
              Priority
              <input value={modalPriority} onChange={(event) => setModalPriority(event.target.value)} />
            </label>
            <p className="muted-copy">
              Priority is applied after the Mac publishes this alias. Authentication type {modalAuthType} is completed with{" "}
              <code>pnpm credentials:add</code>.
            </p>
            <div className="workflow-modal-actions row">
              <button type="button" onClick={() => setModalOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  const priority = Number(modalPriority);
                  setManageAlias(modalAlias);
                  setManageAction("add");
                  void queueManage(modalAlias, "add", Number.isFinite(priority) ? priority : undefined);
                }}
              >
                Continue on Mac
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
