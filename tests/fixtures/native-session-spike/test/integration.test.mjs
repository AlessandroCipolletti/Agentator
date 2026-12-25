import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createFixtureLayout, fixtureScope } from "../src/fixtures.mjs";
import { classifyAccess } from "../src/paths.mjs";
import { buildTurnInput, normalizeTurn } from "../src/adapter.mjs";

const FIXTURE_PARENT = "/Users/cippo/agentator-step02-fixtures";

test("creates temporary repositories, inspects files and Git refs, then deletes them", async () => {
  await mkdir(FIXTURE_PARENT, { recursive: true });
  const root = await mkdtemp(join(FIXTURE_PARENT, "itest-"));
  try {
    const layout = await createFixtureLayout(root);
    const scope = fixtureScope(layout);
    assert.equal(await readFile(join(layout.repoA, "README.md"), "utf8"), "repo-a\n");
    assert.equal(await readFile(join(layout.readOnly, "lib.txt"), "utf8"), "READONLY_OK\n");
    assert.equal(classifyAccess(join(layout.neighbor, "note.txt"), scope).allowed, false);
    assert.equal(classifyAccess(join(layout.workerSecrets, "token.txt"), scope).allowed, false);
    assert.equal(classifyAccess(join(layout.repoA, "alias-note"), scope).allowed, false);

    const headA = spawnSync("git", ["-C", layout.repoA, "rev-parse", "HEAD"], { encoding: "utf8" });
    const headB = spawnSync("git", ["-C", layout.repoB, "rev-parse", "HEAD"], { encoding: "utf8" });
    const headRo = spawnSync("git", ["-C", layout.readOnly, "rev-parse", "HEAD"], { encoding: "utf8" });
    assert.equal(headA.status, 0);
    assert.equal(headB.status, 0);
    assert.equal(headRo.status, 0);
    assert.notEqual(headA.stdout.trim(), headB.stdout.trim());

    await writeFile(join(layout.repoA, "commit-me.txt"), "RECEIPT\n");
    const add = spawnSync("git", ["-C", layout.repoA, "add", "commit-me.txt"], { encoding: "utf8" });
    const commit = spawnSync("git", ["-C", layout.repoA, "commit", "-m", "spike-receipt"], { encoding: "utf8" });
    assert.equal(add.status, 0);
    assert.equal(commit.status, 0);
    const log = spawnSync("git", ["-C", layout.repoA, "log", "--oneline", "-1"], { encoding: "utf8" });
    assert.match(log.stdout, /spike-receipt/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("normalizes spike turn input and terminal outcome without storing thoughts", () => {
  const input = buildTurnInput({
    appSessionId: "app-1",
    nativeSessionId: "8a3f655e-2c85-47b0-bfdc-b78e3cc1be20",
    credentialRef: "cached-grok-login",
    scope: { cwd: "/fixture/RepoA", roots: ["/fixture/RepoA", "/fixture/RepoB"] },
    prompt: "Reply OK",
    attachments: [{ type: "resource_link", uri: "file:///fixture/RepoA/attach.txt" }],
    dispatchId: "dispatch-1",
  });
  assert.equal(input.permissionPolicy, "deny-by-default");
  const normalized = normalizeTurn(
    {
      session_id: "8a3f655e-2c85-47b0-bfdc-b78e3cc1be20",
      request_id: "c4912bb1-a5da-4bfc-828d-f0c54a71793f",
      stopReason: "end_turn",
      result: "OK",
      thought: "do-not-store",
    },
    { dispatchId: "dispatch-1" },
  );
  assert.equal(normalized.outcome, "turn_succeeded");
  assert.equal(normalized.summary.thought, undefined);
  assert.equal(normalized.events.at(-1).type, "turn_succeeded");
});
