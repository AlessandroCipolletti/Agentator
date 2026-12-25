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
  assert.match(auth, /pageshow/);
  assert.match(auth, /visibilitychange/);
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
  assert.match(settings, /pnpm worker:start/);
  assert.match(settings, /online|stale|offline|Reachability/);
});

test("shell encodes reduced motion, skip link, and loading states", async () => {
  const css = await readFile(resolve(root, "src/app/styles.css"), "utf8");
  const page = await readFile(resolve(root, "src/app/PlaceholderPage.tsx"), "utf8");
  const shell = await readFile(resolve(root, "src/app/Shell.tsx"), "utf8");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(shell, /Skip to content/);
  assert.match(page, /aria-busy="true"/);
  assert.match(page, /role="alert"/);
});
