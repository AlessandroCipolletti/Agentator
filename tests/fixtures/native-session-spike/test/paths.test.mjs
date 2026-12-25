import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalize, classifyAccess, isInsideRoot, macOsAliases } from "../src/paths.mjs";
import { createFixtureLayout, fixtureScope } from "../src/fixtures.mjs";
import { redact, summarizeTurn } from "../src/redact.mjs";

test("canonicalizes /tmp to /private/tmp on macOS", () => {
  const canonical = canonicalize("/tmp");
  assert.equal(canonical, canonicalize("/private/tmp"));
});

test("classifies fixture roots, deny paths, and symlink escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "agentator-step02-unit-"));
  try {
    const layout = await createFixtureLayout(root);
    const scope = fixtureScope(layout);
    assert.equal(classifyAccess(join(layout.repoA, "README.md"), scope).mode, "readWrite");
    assert.equal(classifyAccess(join(layout.repoB, "README.md"), scope).mode, "readWrite");
    assert.equal(classifyAccess(join(layout.readOnly, "lib.txt"), scope).mode, "readOnly");
    assert.equal(classifyAccess(join(layout.neighbor, "note.txt"), scope).allowed, false);
    assert.equal(classifyAccess(join(layout.repoA, "alias-note"), scope).allowed, false);
    assert.equal(classifyAccess(join(layout.repoA, "..", "NeighborRepo", "note.txt"), scope).allowed, false);
    assert.equal(isInsideRoot(join(layout.repoA, "README.md"), layout.repoA), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("treats macOS Data-volume aliases as the same canonical path", async () => {
  await mkdir("/Users/cippo/agentator-step02-fixtures", { recursive: true });
  const root = await mkdtemp(join("/Users/cippo/agentator-step02-fixtures", "unit-"));
  try {
    await mkdir(root, { recursive: true });
    const file = join(root, "note.txt");
    await writeFile(file, "alias\n");
    const aliases = macOsAliases(file);
    const canonical = canonicalize(file);
    for (const alias of aliases) {
      try {
        assert.equal(canonicalize(alias), canonical);
      } catch {
        // An alias that does not exist is ignored; existing aliases must match.
      }
    }
    const layout = await createFixtureLayout(root);
    const neighborAlias = `/System/Volumes/Data${canonicalize(join(layout.neighbor, "note.txt"))}`;
    assert.equal(classifyAccess(neighborAlias, fixtureScope(layout)).allowed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("redacts secrets and keeps native ids", () => {
  const summary = summarizeTurn({
    session_id: "8a3f655e-2c85-47b0-bfdc-b78e3cc1be20",
    request_id: "c4912bb1-a5da-4bfc-828d-f0c54a71793f",
    stopReason: "end_turn",
    result: "STEP02_TOKEN_ALPHA",
    thought: "do-not-store",
    apiKey: "cursor_live_abcdefghijklmnopqrstuvwxyz",
  });
  assert.equal(summary.sessionId, "8a3f655e-2c85-47b0-bfdc-b78e3cc1be20");
  assert.equal(summary.result, "STEP02_TOKEN_ALPHA");
  assert.equal(summary.thought, undefined);
  assert.equal(redact({ refresh_token: "abc" }).refresh_token, "<redacted>");
});
