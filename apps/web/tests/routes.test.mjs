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

test("select styling keeps the chevron inset", async () => {
  const css = await readFile(resolve(root, "src/app/styles.css"), "utf8");
  assert.match(css, /appearance:\s*none/);
  assert.match(css, /padding:\s*10px 40px 10px 12px/);
  assert.match(css, /background-position:\s*right 12px center/);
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
