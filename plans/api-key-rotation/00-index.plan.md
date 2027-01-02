# Automatic API key rotation — step index

Implement these steps in order. Do not start a later step until the previous step’s exit criteria pass.

Each step file is self-contained: goal, current code, required changes, tests, and exit criteria.

## Product rules that apply to every step

- One owner. One or more Grok Build user API keys live on the Mac worker.
- Secret add, replace, and remove stay on the Mac CLI: `pnpm credentials:add`, `pnpm credentials:replace`, `pnpm credentials:remove`, `pnpm credentials:list`.
- The remote website never accepts, stores, logs, or displays a raw key.
- Keys have a name and a priority. Lower priority number is consumed first.
- Always use the highest-priority key whose current token period is still available.
- Use the next key only when the current higher-priority key is exhausted.
- When a higher-priority key’s period resets, return to that key even if a later key still has tokens.
- Notify the owner only when every available key is exhausted.
- If the API key list is empty, silently fall back to the cached Grok login on the Mac.
- Do not rotate on throttle, auth failure, or unknown errors.
- If two keys share the same known Grok allowance, they are one pool. A second key on the same pool is not spare capacity.
- Do not invent a weekly period. Use a confirmed reset timestamp from failure metadata or a per-key `grok usage --json` probe.
- Switch keys only at a safe turn boundary.
- If the selected key identity changes, automatically replace the native session and record context/cache loss. Do not ask the owner to rehydrate.
- Verify with unit tests, integration tests, authenticated API checks, and source inspection. Do not run browser tests.
- Do not commit unless the owner asks.

## Steps

1. [01-local-key-metadata.plan.md](01-local-key-metadata.plan.md) — Mac key list, CLI names/priority, per-key health and reset probes.
2. [02-automatic-dispatch-selection.plan.md](02-automatic-dispatch-selection.plan.md) — choose the current key at dispatch; cached-login fallback only when no API keys exist.
3. [03-exhaustion-handoff-restore.plan.md](03-exhaustion-handoff-restore.plan.md) — exhaust, switch, auto-handoff, restore higher-priority key after reset.
4. [04-remove-profile-ui.plan.md](04-remove-profile-ui.plan.md) — remove session profile pickers and slim Settings.
5. [05-closeout.plan.md](05-closeout.plan.md) — remaining tests and full-path confirmation.

## Out of scope for the whole series

- Typing raw API keys into the remote website
- Cross-account quota aggregation when keys share one Grok pool
- Changing model, Fast, or budget policy except where Settings must keep budget controls reachable after the credentials page is slimmed
