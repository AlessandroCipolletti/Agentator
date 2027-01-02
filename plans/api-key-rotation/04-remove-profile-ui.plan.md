# Step 4 — Remove profile UI and slim Settings

## Goal

Remove every user-facing credential-profile choice. Settings should only list API key names, masked identifiers, priority, availability, and reset time, plus CLI instructions for add/replace/remove. Budget and concurrency controls can stay, but they must not be mixed into key rotation.

After this step, the owner cannot pick or switch a profile from a conversation.

## Depends on

- [Step 2](02-automatic-dispatch-selection.plan.md): dispatch no longer needs a session picker
- [Step 3](03-exhaustion-handoff-restore.plan.md): rotation and restore already happen without rehydration

## Product rules for this step

- No Credential profile dropdown on a new session.
- No Credential profile dropdown in Conversation details.
- No “Change profile at this safe boundary”.
- No rehydration prompt for automatic key rotation.
- Settings never accepts a raw key.
- Settings can change priority for an already published key name.
- Settings shows status and reset time when known.
- Add/replace/remove secrets stay on the Mac CLI.
- Cached login is not shown as a selectable profile. If it is mentioned at all, it is only as the silent fallback when no API keys exist.
- Selects, if any remain, must keep the required chevron padding: `appearance: none`, right padding at least 36–44px, chevron inset from the border.

## Current code

- New session pickers:
  - [`apps/web/src/features/sessions/SessionPage.tsx`](../../apps/web/src/features/sessions/SessionPage.tsx) create bar around lines 977–983
  - details frame around lines 1094–1100
  - local state `profileAlias` default `cached-login`
  - `createSession()` sends `profileAlias`
- Existing session picker: [`apps/web/src/features/sessions/SessionDetails.tsx`](../../apps/web/src/features/sessions/SessionDetails.tsx) around lines 156–199
- Quota banners still talk about selected credential and rehydration: [`apps/web/src/features/sessions/SessionPage.tsx`](../../apps/web/src/features/sessions/SessionPage.tsx) around 872–893 and [`apps/web/src/features/sessions/SessionDetails.tsx`](../../apps/web/src/features/sessions/SessionDetails.tsx) around 321
- Settings page: [`apps/web/src/features/credentials/CredentialsPanel.tsx`](../../apps/web/src/features/credentials/CredentialsPanel.tsx)
  - add-profile modal queues a Mac manage request and never takes a raw key
  - policy editor for models, Fast, paid models, failover, confirmed-reset retry, policy group
- Routes/labels: [`apps/web/src/features/settings/SettingsPage.tsx`](../../apps/web/src/features/settings/SettingsPage.tsx), [`apps/web/src/app/Shell.tsx`](../../apps/web/src/app/Shell.tsx)
- Client: [`apps/web/src/api/client.ts`](../../apps/web/src/api/client.ts) `createSession`, `rehydrateSession`, `patchCredentialPolicy`, `queueCredentialManage`
- Source tests: [`apps/web/tests/routes.test.mjs`](../../apps/web/tests/routes.test.mjs) currently require `Credential profile`, `profileAlias`, `pnpm credentials:add`, and `never accepts a raw key`

## Required changes

### Session UI

In [`apps/web/src/features/sessions/SessionPage.tsx`](../../apps/web/src/features/sessions/SessionPage.tsx):

- Remove both Credential profile selects.
- Stop sending `profileAlias` on create.
- Stop loading credentials just to fill a picker.
- Keep optional title.
- Change quota banners so they say all available keys are exhausted, with confirmed reset time when known. Link to Settings only as a status page, not as a profile chooser.
- Remove rehydrate buttons for automatic rotation.

In [`apps/web/src/features/sessions/SessionDetails.tsx`](../../apps/web/src/features/sessions/SessionDetails.tsx):

- Remove credential profile display/select and rehydrate controls tied to profile switching.
- Keep other session details.

### Settings UI

Rewrite [`apps/web/src/features/credentials/CredentialsPanel.tsx`](../../apps/web/src/features/credentials/CredentialsPanel.tsx) to show:

- API key name
- masked identifier
- priority, editable
- availability
- reset time when known
- CLI instructions: `pnpm credentials:add`, `pnpm credentials:replace`, `pnpm credentials:remove`, `pnpm credentials:list`
- the existing rule that the hosted page never accepts a raw key

Remove from this page:

- Add local profile modal that asks for auth type
- Permit failover
- Policy group
- Per-profile model allowlist, unless a later owner request restores it
- Fast / paid third-party profile toggles
- Confirmed-reset retry toggle
- Automatic credential switching toggle

Keep budget and concurrency settings reachable. They may stay on the same Settings section below the key list, or remain in the existing details block. Do not delete budget APIs.

Priority edits still use `PATCH /api/v1/credentials/{id}/policy` with `expectedRevision` and `priority`. Do not add a raw-key field.

### Client and contracts

- [`apps/web/src/api/client.ts`](../../apps/web/src/api/client.ts): stop requiring `profileAlias` for session create.
- [`packages/contracts/src/index.ts`](../../packages/contracts/src/index.ts): session records may still include last-used alias for diagnostics, but the UI must not present it as a choice.
- `rehydrateSession()` can remain unused by the UI.

### Copy

- Settings section label can become `API keys` or stay `Credentials & budgets` if budgets remain on that page. Prefer a label that matches the slim page.
- Update [`apps/web/src/app/Shell.tsx`](../../apps/web/src/app/Shell.tsx) if the section title changes.

## Files to change

- [`apps/web/src/features/sessions/SessionPage.tsx`](../../apps/web/src/features/sessions/SessionPage.tsx)
- [`apps/web/src/features/sessions/SessionDetails.tsx`](../../apps/web/src/features/sessions/SessionDetails.tsx)
- [`apps/web/src/features/credentials/CredentialsPanel.tsx`](../../apps/web/src/features/credentials/CredentialsPanel.tsx)
- [`apps/web/src/features/settings/SettingsPage.tsx`](../../apps/web/src/features/settings/SettingsPage.tsx)
- [`apps/web/src/app/Shell.tsx`](../../apps/web/src/app/Shell.tsx)
- [`apps/web/src/api/client.ts`](../../apps/web/src/api/client.ts)
- [`apps/web/tests/routes.test.mjs`](../../apps/web/tests/routes.test.mjs)
- any other web source-inspection test that asserts `Credential profile` or profile policy controls

## Files not to change in this step

- Worker secret store and CLI, unless list output is needed by docs in the UI
- Rotation algorithm from step 3
- Budget calculation rules

## Tests

Update [`apps/web/tests/routes.test.mjs`](../../apps/web/tests/routes.test.mjs):

- session sources no longer contain `Credential profile`
- session create no longer sends `profileAlias`
- Settings still mentions `pnpm credentials:add`
- Settings still says the page never accepts a raw key
- Settings no longer requires policy group, failover, or permitted-model profile controls
- Settings shows priority

Keep select-chevron tests passing if any select remains.

## Verification

```bash
pnpm --filter @agentator/web test
```

Do not run browser tests. If a remaining step still needs an owner UI check, record it as not run by the agent.

## Exit criteria

- New and existing session pages have no credential profile controls.
- Settings lists names, priority, and status, and still refuses raw keys.
- Priority can be changed from Settings.
- Web tests pass.

## Do not start step 5 until

All exit criteria above are true.
