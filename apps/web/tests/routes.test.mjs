import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("placeholder routes are declared", async () => {
  const source = await readFile(resolve(root, "src/app/routes.ts"), "utf8");
  for (const label of ["Login", "Workspace", "Project", "Conversation", "Inbox", "Workflows", "Settings"]) {
    assert.match(source, new RegExp(label));
  }
});

test("login and device management screens exist", async () => {
  const login = await readFile(resolve(root, "src/features/auth/LoginPage.tsx"), "utf8");
  const devices = await readFile(resolve(root, "src/features/settings/DevicesPanel.tsx"), "utf8");
  const client = await readFile(resolve(root, "src/api/client.ts"), "utf8");
  assert.match(login, /type="password"/);
  assert.equal(login.includes("signup"), false);
  assert.match(devices, /Revoke all devices/);
  assert.match(devices, /Log out/);
  assert.match(client, /credentials: "include"/);
  assert.equal(client.includes("localStorage"), false);
  const auth = await readFile(resolve(root, "src/features/auth/AuthProvider.tsx"), "utf8");
  const cache = await readFile(resolve(root, "src/features/auth/privateCache.ts"), "utf8");
  assert.match(auth, /pageshow/);
  assert.match(auth, /visibilitychange/);
  assert.match(auth, /clearPrivateCache/);
  assert.match(cache, /agentator\.workspace\.cache/);
});

test("select styling keeps the chevron inset", async () => {
  const css = await readFile(resolve(root, "src/app/styles.css"), "utf8");
  assert.match(css, /appearance:\s*none/);
  assert.match(css, /padding:\s*10px 40px 10px 12px/);
  assert.match(css, /background-position:\s*right 12px center/);
});

test("workspace and settings expose worker inventory status", async () => {
  const workspace = await readFile(resolve(root, "src/features/workspace/WorkspacePage.tsx"), "utf8");
  const settings = await readFile(resolve(root, "src/features/settings/WorkerStatusPanel.tsx"), "utf8");
  assert.match(workspace, /Refresh inventory/);
  assert.match(workspace, /Cached inventory timestamp/);
  assert.match(workspace, /broken scope/);
  assert.match(workspace, /Root reference/);
  assert.match(workspace, /visibilitychange/);
  assert.match(settings, /visibilitychange/);
  assert.match(workspace, /Create project/);
  assert.match(workspace, /New global session/);
  assert.match(workspace, /Rename/);
  assert.match(workspace, /Move up/);
  assert.match(workspace, /Project archive filter/);
  assert.match(workspace, /Create folder/);
  assert.match(workspace, /Confirm destination stays under the workspace/);
  const project = await readFile(resolve(root, "src/features/projects/ProjectPage.tsx"), "utf8");
  const session = await readFile(resolve(root, "src/features/sessions/SessionPage.tsx"), "utf8");
  assert.match(project, /Archive filter/);
  assert.match(project, /localStorage/);
  assert.match(session, /Rebind idle scope/);
  assert.match(session, /Worker status/);
  assert.match(session, /disabled=\{!canRebind\}/);
  assert.match(session, /Copy prompt/);
  assert.match(session, /Copy result/);
  assert.match(session, /Stop \/ cancel/);
  assert.match(session, /Pause/);
  assert.match(session, /agentator\.draft\./);
  assert.match(session, /visibilitychange/);
  assert.match(session, /Fixture runtime is test-only/);
  assert.match(session, /Plan artifact/);
  assert.match(session, /fetchCapabilities/);
  assert.match(session, /grok-4.7/);
  assert.equal(session.includes('?? "default"'), false);
  assert.equal(session.includes("next.defaultModel"), false);
  assert.match(session, /unsupported_capability/);
  assert.equal(session.includes('value="fixture"'), false);
  assert.match(session, /Work is queued/);
  assert.match(session, /Recovery needed/);
  assert.match(session, /Exactly-once external side effects are not guaranteed/);
  assert.match(session, /Fresh-session handoff/);
  assert.match(session, /Retry verified never started/);
  assert.match(session, /Skip with audit/);
  assert.match(session, /Recovering:/);
  assert.match(session, /not identical/);
  assert.match(session, /awaiting_answer/);
  assert.match(session, /Waiting for an owner/);
  assert.match(session, /permission decision/);
  assert.match(session, /plan review/);
  assert.match(session, /!session \|\|/);
  assert.equal(session.includes("Approvals arrive with the interaction bridge"), false);
  assert.equal(session.includes("Cards and inbox arrive in a later step"), false);
  assert.match(session, /InteractionCards/);
  assert.match(session, /Composer text is a follow-up/);
  const cards = await readFile(resolve(root, "src/features/interactions/InteractionCards.tsx"), "utf8");
  const inbox = await readFile(resolve(root, "src/features/inbox/InboxPage.tsx"), "utf8");
  const app = await readFile(resolve(root, "src/app/App.tsx"), "utf8");
  assert.match(cards, /Submit answer/);
  assert.match(cards, /Allow/);
  assert.match(cards, /Deny/);
  assert.match(cards, /Accepted/);
  assert.match(cards, /Acknowledged/);
  assert.match(cards, /plan review/);
  assert.match(cards, /always-approve/);
  assert.match(cards, /Confirm this sensitive allow/);
  assert.match(inbox, /Opening a row never submits an answer/);
  assert.match(inbox, /Blocked reason/);
  assert.match(inbox, /visibilitychange/);
  assert.match(app, /InboxPage/);
  assert.match(app, /WorkflowsPage/);
  assert.match(session, /cancelledUnsent/);
  assert.match(session, /resyncRequired/);
  assert.match(session, /same idempotency key/);
  assert.equal(session.includes("thinking"), false);
  assert.equal(session.includes("toolLog"), false);
  assert.match(project, /disabled=\{folder.id === primaryId\}/);
  assert.match(workspace, /Roots:/);
  assert.match(project, /Load more sessions/);
  assert.match(workspace, /Load more projects/);
  const shell = await readFile(resolve(root, "src/app/Shell.tsx"), "utf8");
  assert.match(shell, /Menu/);
  assert.match(settings, /pnpm worker:start/);
  assert.match(settings, /online|stale|offline|Reachability/);
});

test("shell encodes reduced motion, skip link, and loading states", async () => {
  const css = await readFile(resolve(root, "src/app/styles.css"), "utf8");
  const page = await readFile(resolve(root, "src/app/PlaceholderPage.tsx"), "utf8");
  const shell = await readFile(resolve(root, "src/app/Shell.tsx"), "utf8");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /nav-toggle/);
  assert.match(shell, /Skip to content/);
  assert.match(page, /aria-busy="true"/);
  assert.match(page, /role="alert"/);
});
