import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentAttachmentMeta, validateAttachmentRefs } from "../dist/execution/attachments.js";
import { discoverFiles, verifyExpectedArtifact } from "../dist/workspace/discover.js";
import { placePlanInDirectory, previewWorkspaceFile } from "../dist/workspace/plans.js";

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "agentator-discover-"));
  mkdirSync(join(root, "RepoA", "plans", "run-abc", "steps"), { recursive: true });
  mkdirSync(join(root, "RepoA", "plans", "old", "steps"), { recursive: true });
  mkdirSync(join(root, "RepoB"), { recursive: true });
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "01-auth.plan.md"), "# one\n");
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "02-api.plan.md"), "# two\n");
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "10-ui.plan.md"), "# ten\n");
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "master.plan.md"), "# master\n");
  writeFileSync(join(root, "RepoA", "plans", "old", "steps", "01-stale.plan.md"), "# old\n");
  writeFileSync(join(root, "RepoB", "secret.plan.md"), "# other\n");
  return root;
}

test("natural sort places 01, 02, then 10", () => {
  const root = fixtureRoot();
  const files = discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    sort: "natural",
    minItems: 1,
    requireContiguousIndex: false,
    runDirectory: "plans/run-abc",
    masterBasename: "master.plan.md",
  });
  assert.deepEqual(files.map((item) => item.basename), ["01-auth.plan.md", "02-api.plan.md", "10-ui.plan.md"]);
  assert.deepEqual(files.map((item) => item.numericIndex), [1, 2, 10]);
  assert.equal(files[0].relativePath, "RepoA/plans/run-abc/steps/01-auth.plan.md");
  assert.match(files[0].contentHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(files[1].numericIndex < files[2].numericIndex, true);
  rmSync(root, { recursive: true, force: true });
});

test("lexicographic trap does not put 10 before 02", () => {
  const root = fixtureRoot();
  const files = discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    sort: "numeric",
    minItems: 1,
  });
  assert.equal(files[0].basename, "01-auth.plan.md");
  assert.equal(files[1].basename, "02-api.plan.md");
  assert.equal(files[2].basename, "10-ui.plan.md");
  rmSync(root, { recursive: true, force: true });
});

test("duplicate indices, empty lists, and non-contiguous sequences are rejected", () => {
  const root = fixtureRoot();
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "02-dup.plan.md"), "# dup\n");
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    sort: "natural",
    minItems: 1,
  }), /duplicate_index/);
  rmSync(join(root, "RepoA", "plans", "run-abc", "steps", "02-dup.plan.md"));
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/missing/*.plan.md",
    minItems: 1,
  }), /empty_discovery/);
  rmSync(join(root, "RepoA", "plans", "run-abc", "steps", "02-api.plan.md"));
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    sort: "natural",
    minItems: 1,
    requireContiguousIndex: true,
  }), /noncontiguous_index/);
  rmSync(root, { recursive: true, force: true });
});

test("master plan, older run directories, traversal, wrong root, and symlink escape are rejected or excluded", () => {
  const root = fixtureRoot();
  const files = discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/**/*.plan.md",
    sort: "natural",
    minItems: 1,
    runDirectory: "plans/run-abc/steps",
    masterBasename: "master.plan.md",
  });
  assert.equal(files.some((item) => item.basename === "master.plan.md"), false);
  assert.equal(files.some((item) => item.relativePath.includes("/plans/old/")), false);
  assert.equal(files.every((item) => item.relativePath.startsWith("RepoA/")), true);
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "../RepoB/*.plan.md",
    minItems: 1,
  }), /path_traversal/);
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "missing",
    rootRelative: "MissingRepo",
    glob: "plans/*.plan.md",
    minItems: 1,
  }));
  const outside = mkdtempSync(join(tmpdir(), "agentator-discover-out-"));
  writeFileSync(join(outside, "escape.plan.md"), "# escape\n");
  symlinkSync(join(outside, "escape.plan.md"), join(root, "RepoA", "plans", "run-abc", "steps", "99-escape.plan.md"));
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    minItems: 1,
  }), /symlink_escape|Canonical path escaped|outside/);
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("stale hash and missing discovered files fail attachment without substitution", () => {
  const root = fixtureRoot();
  const files = discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    minItems: 1,
  });
  const first = files[0];
  assert.equal(validateAttachmentRefs(root, [first], [{ folderId: "repo-a", relativePath: "RepoA" }]), first.relativePath);
  writeFileSync(join(root, first.relativePath), "# changed\n");
  assert.throws(() => validateAttachmentRefs(root, [first], [{ folderId: "repo-a", relativePath: "RepoA" }]), /attachment_mismatch/);
  assert.equal(validateAttachmentRefs(root, [first], [{ folderId: "repo-a", relativePath: "RepoA" }], "reread"), first.relativePath);
  const refreshed = currentAttachmentMeta(root, first.relativePath);
  assert.equal(refreshed.relativePath, first.relativePath);
  assert.notEqual(refreshed.contentHash, first.contentHash);
  assert.equal(refreshed.size > 0, true);
  rmSync(join(root, files[1].relativePath));
  assert.throws(() => validateAttachmentRefs(root, [files[1]], [{ folderId: "repo-a", relativePath: "RepoA" }]));
  rmSync(root, { recursive: true, force: true });
});

test("expected artifacts and plan copy stay inside the workspace", () => {
  const root = fixtureRoot();
  const verified = verifyExpectedArtifact(root, "RepoA/plans/run-abc/steps/01-auth.plan.md");
  assert.equal(verified.relativePath, "RepoA/plans/run-abc/steps/01-auth.plan.md");
  const placed = placePlanInDirectory({
    workspaceRoot: root,
    sourceRelativePath: "RepoA/plans/run-abc/master.plan.md",
    destinationDirectory: "RepoA/plans/run-abc/copied",
    rootId: "repo-a",
  });
  assert.equal(placed.copied, true);
  assert.equal(placed.relativePath, "RepoA/plans/run-abc/copied/master.plan.md");
  assert.equal(placed.sourceHash, placed.destinationHash);
  assert.throws(() => verifyExpectedArtifact(root, "RepoA/plans/run-abc/steps/missing.plan.md"));
  rmSync(root, { recursive: true, force: true });
});

test("secret files are excluded and unsupported or oversized matches fail visibly", () => {
  const root = fixtureRoot();
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "secrets.plan.md"), "# secret\n");
  const files = discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    minItems: 1,
  });
  assert.equal(files.some((item) => item.basename === "secrets.plan.md"), false);
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "bad.exe"), "nope\n");
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*",
    minItems: 1,
  }), /unsupported_format/);
  writeFileSync(join(root, "RepoA", "plans", "run-abc", "steps", "11-huge.plan.md"), "x".repeat(262145));
  assert.throws(() => discoverFiles({
    workspaceRoot: root,
    rootId: "repo-a",
    rootRelative: "RepoA",
    glob: "plans/run-abc/steps/*.plan.md",
    minItems: 1,
  }), /file_too_large/);
  assert.throws(() => validateAttachmentRefs(root, [{
    rootId: "repo-a",
    relativePath: "RepoA/plans/run-abc/steps/secrets.plan.md",
    basename: "secrets.plan.md",
  }], [{ folderId: "repo-a", relativePath: "RepoA" }]), /attachment_secret/);
  assert.throws(() => validateAttachmentRefs(root, [{
    rootId: "repo-a",
    relativePath: "RepoA/plans/run-abc/steps/missing.plan.md",
    basename: "missing.plan.md",
  }], [{ folderId: "repo-a", relativePath: "RepoA" }]), /attachment_missing/);
  rmSync(root, { recursive: true, force: true });
});

test("bounded plan preview returns file contents and rejects traversal or hash mismatch", () => {
  const root = fixtureRoot();
  const preview = previewWorkspaceFile({
    workspaceRoot: root,
    relativePath: "RepoA/plans/run-abc/steps/02-api.plan.md",
  });
  assert.equal(preview.preview, "# two\n");
  assert.equal(preview.previewTruncated, false);
  assert.match(preview.contentHash, /^sha256:[0-9a-f]{64}$/);
  assert.throws(() => previewWorkspaceFile({
    workspaceRoot: root,
    relativePath: "../outside.plan.md",
  }), /traversal|outside|Path/);
  assert.throws(() => previewWorkspaceFile({
    workspaceRoot: root,
    relativePath: "RepoA/plans/run-abc/steps/02-api.plan.md",
    expectedHash: "sha256:" + "b".repeat(64),
  }), /attachment_mismatch/);
  rmSync(root, { recursive: true, force: true });
});
