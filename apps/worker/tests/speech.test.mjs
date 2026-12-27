import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerJournal } from "../dist/journal/sqlite.js";
import { listAttachableFiles } from "../dist/workspace/list-files.js";
import { stageBytes } from "../dist/workspace/staging.js";
import { speechSetupError, transcribeLocal, whisperModelCached } from "../dist/speech/index.js";
import { createHash } from "node:crypto";

test("private staging verifies hash and size", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentator-stage-"));
  const bytes = Buffer.from("plan body");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const staged = stageBytes({
    agentDataDir: dir,
    id: "11111111-1111-4111-8111-111111111111",
    bytes,
    expectedHash: `sha256:${hash}`,
    expectedSize: bytes.length,
  });
  assert.equal(staged.hash, hash);
  assert.throws(() => stageBytes({
    agentDataDir: dir,
    id: "11111111-1111-4111-8111-111111111111",
    bytes,
    expectedHash: "00".repeat(32),
    expectedSize: bytes.length,
  }), /attachment_mismatch/);
  const journal = new WorkerJournal(dir);
  journal.recordAttachmentReceipt({
    id: "r1",
    kind: "download",
    attachmentId: "11111111-1111-4111-8111-111111111111",
    hash,
    size: bytes.length,
    stagingPath: staged.path,
    status: "staged",
  });
  journal.close();
  rmSync(dir, { recursive: true, force: true });
});

test("local file listing stays inside the workspace and skips secrets", () => {
  const root = mkdtempSync(join(tmpdir(), "agentator-list-"));
  mkdirSync(join(root, "RepoA"));
  writeFileSync(join(root, "RepoA", "generated.plan.md"), "# Plan\n");
  writeFileSync(join(root, "RepoA", ".env"), "SECRET=1\n");
  const files = listAttachableFiles({
    workspaceRoot: root,
    roots: [{ folderId: "root-a", relativePath: "RepoA" }],
  });
  assert.equal(files.some((item) => item.relativePath === "RepoA/generated.plan.md"), true);
  assert.equal(files.some((item) => item.displayName === ".env"), false);
  rmSync(root, { recursive: true, force: true });
});

test("local Whisper transcribes generated Italian and English clips", { timeout: 600_000 }, () => {
  const setup = speechSetupError();
  assert.equal(setup, null, "whisper and ffmpeg must be installed locally");
  const dir = mkdtempSync(join(tmpdir(), "agentator-speech-"));
  const english = join(dir, "en.wav");
  const italian = join(dir, "it.wav");
  const sayEn = spawnSync("/usr/bin/say", ["-o", english, "--data-format=LEI16@16000", "The private upload is ready"], { encoding: "utf8" });
  const sayIt = spawnSync("/usr/bin/say", ["-v", "Alice", "-o", italian, "--data-format=LEI16@16000", "Il caricamento privato e pronto"], { encoding: "utf8" });
  assert.equal(sayEn.status, 0, sayEn.stderr);
  assert.equal(sayIt.status, 0, sayIt.stderr);
  const enText = transcribeLocal({ audioPath: english, language: "en", workDir: join(dir, "en") }).toLowerCase();
  const itText = transcribeLocal({ audioPath: italian, language: "it", workDir: join(dir, "it") }).toLowerCase();
  assert.match(enText, /upload|ready|private/);
  assert.match(itText, /caricamento|privato|pronto|upload/);
  assert.equal(whisperModelCached("tiny") || whisperModelCached(), true);
  rmSync(dir, { recursive: true, force: true });
});

test("local Whisper accepts a generated clip longer than five minutes", { timeout: 900_000 }, () => {
  const setup = speechSetupError();
  assert.equal(setup, null, "whisper and ffmpeg must be installed locally");
  const dir = mkdtempSync(join(tmpdir(), "agentator-long-"));
  const clip = join(dir, "long.wav");
  const spoken = spawnSync("/usr/bin/say", ["-o", join(dir, "phrase.aiff"), "Keep the draft editable after dictation."], { encoding: "utf8" });
  assert.equal(spoken.status, 0, spoken.stderr);
  const looped = spawnSync("/opt/homebrew/bin/ffmpeg", [
    "-y",
    "-stream_loop",
    "40",
    "-i",
    join(dir, "phrase.aiff"),
    "-t",
    "310",
    "-ac",
    "1",
    "-ar",
    "16000",
    clip,
  ], { encoding: "utf8" });
  assert.equal(looped.status, 0, looped.stderr);
  const text = transcribeLocal({ audioPath: clip, language: "en", workDir: join(dir, "out") }).toLowerCase();
  assert.match(text, /draft|editable|dictation|keep/);
  rmSync(dir, { recursive: true, force: true });
});
