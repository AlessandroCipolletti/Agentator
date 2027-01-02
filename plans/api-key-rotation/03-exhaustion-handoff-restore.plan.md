# Step 3 — Exhaustion, automatic handoff, and period restore

## Goal

When the current key hits confirmed quota exhaustion, continue automatically on the next available key at a safe turn boundary. When a higher-priority key’s period resets, return to that key even if a later key still has tokens. If every key is exhausted, pause and notify. If the selected identity changes, replace the native session automatically.

Do not remove the profile UI in this step. The UI may still show old controls, but runtime behavior must already follow automatic rotation.

## Depends on

- [Step 1](01-local-key-metadata.plan.md): per-key health and reset times
- [Step 2](02-automatic-dispatch-selection.plan.md): dispatch already selects the highest-priority available key

## Product rules for this step

- Rotate only on confirmed quota exhaustion.
- Do not rotate on throttle, auth failure, billing disabled, or unknown errors.
- Switch only at a safe turn boundary. A mid-turn quota stop stays `recovering` until the partial turn is reconciled.
- After exhaustion, mark that key, and its shared pool if known, exhausted. Store confirmed `resetAt` from failure metadata or the per-key usage probe.
- Then select the next available key with the step 2 selector and continue the queued work.
- When key 1’s reset time arrives, mark key 1 ready and use it on the next request, even if key 2 still has tokens.
- Resume `quota_blocked` sessions automatically when any key becomes available again.
- Notify only when no API key is available and cached login is not the active fallback.
- Native Grok sessions are not assumed to cross identities. If the selected key identity differs from the journal `auth_identity_ref`, forget the old native mapping, start a replacement native session, and record context/cache loss.
- Do not ask the owner to rehydrate for this automatic switch.
- Do not invent a reset time. If reset is unknown, keep the key exhausted until a later per-key probe reports a reset or the key succeeds again.

## Current code

- Exhaustion handling: `handleQuotaBoundary()` in [`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php)
  - marks the current alias exhausted
  - if a failover candidate exists, sets `rehydration_required = 1` and `failover_alias`
  - does **not** switch `profile_alias` until the owner rehydrates
- Candidate rules: `eligibleFailover()` requires `permitFailover`, a non-empty policy group, and a distinct known allowance.
- Rehydration: `acceptRehydration()` and `POST /api/v1/sessions/{id}/rehydrate`
- Reset restore: `releaseConfirmedQuotaPauses()` and `restoreAllowanceIfResetDue()` currently require `retryOnConfirmedReset`
- Call sites:
  - [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php) around quota result handling
  - [`apps/server/src/Workflow/WorkflowRunService.php`](../../apps/server/src/Workflow/WorkflowRunService.php) around lines 1909 and 3001–3023
- Notifications: [`apps/server/tests/PushTest.php`](../../apps/server/tests/PushTest.php) expects quota blocked text `A session is blocked by quota`
- Native journal: [`apps/worker/src/journal/sqlite.ts`](../../apps/worker/src/journal/sqlite.ts) `rememberNativeSession()` / `forgetNativeSession()`
- Resume currently loads the stored native id and does not compare it to the newly selected identity: [`apps/worker/src/provider/grok-adapter.ts`](../../apps/worker/src/provider/grok-adapter.ts) `resumeSession()`
- Worker clears the journal mapping today only on recovery `handoff` in [`apps/worker/src/runtime.ts`](../../apps/worker/src/runtime.ts)

## Required changes

### Server exhaustion path

Rewrite `handleQuotaBoundary()` so that at a safe boundary it:

1. Marks the exhausted key/pool.
2. Runs the step 2 selector.
3. If another key is available, updates the session’s last-used alias, clears `rehydration_required`, and leaves the queue intact so the next dispatch uses the new key.
4. If no key is available, sets `quota_blocked` and writes the existing quota notification.

Do not require `permitFailover`, policy group, or owner rehydration for this automatic path.

Keep mid-turn uncertainty as `recovering` with no switch.

### Automatic native handoff

When the next turn’s selected identity differs from the stored native identity:

- Server: clear `sessions.native_session_ref` and record context/cache loss, similar to current rehydration replacement, but without waiting for owner action.
- Worker: if journal `auth_identity_ref` differs from the current dispatch identity, call `forgetNativeSession()` and create a new native session.
- Write a bounded replacement marker in the transcript. Do not claim the native conversation is identical.
- Mark open approvals stale, as current rehydration already does.

### Period restore

- Restore a key automatically when its confirmed `resetAt` is due. Remove the `retryOnConfirmedReset` gate for this path.
- After restore, the step 2 selector must prefer that higher-priority key again.
- `releaseConfirmedQuotaPauses()` must resume sessions when **any** key is available, not only when the previously pinned alias reset.
- Workflow `paused_quota` runs must resume under the same rule.

### Notifications

- Keep a quota notification when all keys are exhausted.
- Do not notify merely because rotation moved from key 1 to key 2.
- Update copy if it still says “selected credential” in a way that implies a user-chosen profile. Runtime notification can stay generic: all available keys are exhausted.

### Compatibility

- Existing `POST /rehydrate` can remain for old sessions until step 4 removes the UI, but new automatic switches must not require it.
- Shared-pool keys still exhaust together.

## Files to change

- [`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php)
- [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php)
- [`apps/server/src/Workflow/WorkflowRunService.php`](../../apps/server/src/Workflow/WorkflowRunService.php)
- [`apps/worker/src/execution/turn.ts`](../../apps/worker/src/execution/turn.ts)
- [`apps/worker/src/runtime.ts`](../../apps/worker/src/runtime.ts)
- [`apps/worker/src/provider/grok-adapter.ts`](../../apps/worker/src/provider/grok-adapter.ts)
- [`apps/worker/src/journal/sqlite.ts`](../../apps/worker/src/journal/sqlite.ts) only if identity compare helpers are needed
- [`apps/server/tests/FailoverTest.php`](../../apps/server/tests/FailoverTest.php)
- [`apps/server/tests/CredentialTest.php`](../../apps/server/tests/CredentialTest.php)
- [`apps/server/tests/WaitingTest.php`](../../apps/server/tests/WaitingTest.php) if quota pause assertions change
- [`apps/server/tests/PushTest.php`](../../apps/server/tests/PushTest.php) if notification text changes
- [`apps/worker/tests/credentials.test.mjs`](../../apps/worker/tests/credentials.test.mjs)
- [`apps/worker/tests/adapter.test.mjs`](../../apps/worker/tests/adapter.test.mjs) if resume/create identity checks change

## Files not to change in this step

- Session profile dropdowns and Settings layout, unless a banner would otherwise instruct the owner to rehydrate for automatic rotation
- CLI secret entry
- Budget formulas

## Tests

Replace or rewrite failover tests so they prove the new behavior:

- key 1 exhausted at a safe boundary, next turn uses key 2, no rehydration required
- key 1 reset due, next turn uses key 1 again while key 2 is still ready
- all keys exhausted, session `quota_blocked`, queue retained, notification written
- throttle does not rotate
- auth failure does not rotate
- unknown error does not rotate
- mid-turn quota stays recovering and does not switch
- shared-pool sibling is not used as spare capacity
- identity change forgets the old native session and creates a replacement
- unconfirmed reset time is not invented

Keep classifier tests that confirmed reset timestamps are stored only when parseable.

## Verification

```bash
pnpm --filter @agentator/worker test
pnpm test:server
```

Do not run browser tests. Do not deliberately exhaust a real paid account.

## Exit criteria

- Fixture tests prove key 1 exhaustion uses key 2 without owner action.
- Fixture tests prove key 1 reset returns traffic to key 1.
- All-keys exhaustion pauses and notifies.
- Native identity change starts a replacement session automatically.
- Worker and server tests for this step pass.

## Do not start step 4 until

All exit criteria above are true.
