# Step 2 — Automatic dispatch selection

## Goal

Every agent request must use the highest-priority API key whose current period is available. The session must no longer depend on a user-chosen `profileAlias` for dispatch. If no API keys exist, silently use the cached Grok login.

Do not implement exhaustion switching, native handoff, or UI removal in this step. After this step, the old profile pickers may still be visible, but dispatch must ignore them.

## Depends on

[Step 1](01-local-key-metadata.plan.md) is complete: each key publishes its own health, priority, and reset time.

## Product rules for this step

- Lower priority number wins.
- A key is available only if it is enabled, not `auth_failed`, not `disabled`, not `unavailable`, not `exhausted`, and not currently throttled.
- If two keys share the same known allowance and that pool is exhausted, neither is available.
- If at least one API key exists, do not use cached login for dispatch.
- If no API key exists, use `cached-login`.
- A prompt still cannot choose a key. Ignore or reject a client-supplied `profileAlias` that tries to override automatic selection.
- Persist the key actually used on the turn and command payload for audit.
- Keep model allowlist, Fast, budget, and admission checks. Apply them to the automatically selected key.
- Do not rotate yet when the selected key later exhausts. That is step 3.

## Current code

- Session create stores a requested alias through `CredentialService::resolveAlias()` in [`apps/server/src/Session/ConversationService.php`](../../apps/server/src/Session/ConversationService.php).
- Manual send uses the session alias:
  - [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php) lines around 86–90 and 178–207
  - `sessionAlias()` then `assertDispatchAllowed()`
  - command payload `profileAlias`
- Workflow start/dispatch does the same in [`apps/server/src/Workflow/WorkflowRunService.php`](../../apps/server/src/Workflow/WorkflowRunService.php) around lines 144–148, 665, 1432, 2590.
- Worker dispatch:
  - [`apps/worker/src/execution/turn.ts`](../../apps/worker/src/execution/turn.ts) resolves `payload.profileAlias`
  - [`apps/worker/src/runtime.ts`](../../apps/worker/src/runtime.ts) does the same for workflow/control paths
  - [`apps/worker/src/credentials/policy.ts`](../../apps/worker/src/credentials/policy.ts) `resolveDispatchProfile()` loads that alias
  - `childCannotChangeProfile()` currently throws if payload alias differs from session alias
- Native identity:
  - API key identity ref is the alias
  - cached login identity ref is `cached-grok-login`
  - [`apps/worker/src/provider/grok-adapter.ts`](../../apps/worker/src/provider/grok-adapter.ts) stores `auth_identity_ref` on the journal row

## Required changes

### Server selector

Add a selector on [`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php), for example `selectDispatchAlias(string $workerId, string $model): string`.

Selection order:

1. Load enabled `user_api_key` rows for the worker, ordered by `priority ASC`, then `alias ASC`.
2. Skip keys that fail the availability rules above.
3. Return the first remaining key.
4. If the worker has no API key rows, return `cached-login`.
5. If API keys exist but none are available, throw `profile_unavailable` so step 3 can later turn that into all-keys-exhausted handling. In this step, do not switch keys after a later quota failure.

Keep `assertDispatchAllowed()` and run it against the selected alias.

### Session create and send

- [`apps/server/src/Session/ConversationService.php`](../../apps/server/src/Session/ConversationService.php): session create may still store a `profile_alias` for compatibility, but it must not require the client to choose one. Prefer storing the currently selected alias or `cached-login` as last-used metadata only.
- [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php): on send, select the dispatch alias automatically. Do not use the session’s stored alias as the authority. If the request body includes a different `profileAlias`, reject with `profile_scope` or ignore it; do not let the client pick a key.
- Write the selected alias onto the turn and command payload.
- [`apps/server/src/Workflow/WorkflowRunService.php`](../../apps/server/src/Workflow/WorkflowRunService.php): same selection for workflow start and generated prompt jobs.

### Worker

- Trust the server-selected `profileAlias` on the command payload.
- Relax `childCannotChangeProfile()` so a later automatic key change is not treated as a child prompt widening scope. A prompt body still cannot supply its own key.
- `resolveDispatchProfile()` continues to load the selected alias and inject that key.
- If the payload alias is missing and no API keys exist, keep the cached-login fallback.

### Compatibility

- Existing sessions created with `cached-login` or an old profile alias must still dispatch.
- After this step, even if Settings or session pages still show profile controls, those controls must not decide which key a new turn uses.

## Files to change

- [`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php)
- [`apps/server/src/Session/ConversationService.php`](../../apps/server/src/Session/ConversationService.php)
- [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php)
- [`apps/server/src/Workflow/WorkflowRunService.php`](../../apps/server/src/Workflow/WorkflowRunService.php)
- [`apps/worker/src/credentials/policy.ts`](../../apps/worker/src/credentials/policy.ts)
- [`apps/worker/src/execution/turn.ts`](../../apps/worker/src/execution/turn.ts)
- [`apps/worker/src/runtime.ts`](../../apps/worker/src/runtime.ts)
- [`apps/server/tests/CredentialTest.php`](../../apps/server/tests/CredentialTest.php)
- [`apps/server/tests/TurnTest.php`](../../apps/server/tests/TurnTest.php) if send assertions mention session alias
- [`apps/worker/tests/credentials.test.mjs`](../../apps/worker/tests/credentials.test.mjs)

## Files not to change in this step

- Quota failover / rehydration UX
- Session profile dropdowns and Settings layout, except if a test would otherwise fail because dispatch no longer honors the picker
- Budget formulas

## Tests

Add or update coverage for:

- two keys, priorities 1 and 2, dispatch uses priority 1
- priority 1 exhausted or disabled, dispatch uses priority 2
- no API keys, dispatch uses `cached-login`
- API keys exist, cached login is not selected
- client `profileAlias` cannot override automatic selection
- selected alias is stored on the turn and command payload
- model not permitted on the selected key still fails closed
- shared-pool exhausted keys are both unavailable

Existing tests that assumed the session alias is the dispatch alias must be updated.

## Verification

```bash
pnpm --filter @agentator/worker test
pnpm test:server
```

Do not run browser tests.

## Exit criteria

- A new request uses the highest-priority available API key without needing a session picker.
- Empty key list still falls back to cached login.
- Client payloads cannot choose a key.
- Worker and server tests for this step pass.
- Exhaustion still does not automatically continue on the next key. That remains step 3.

## Do not start step 3 until

All exit criteria above are true.
