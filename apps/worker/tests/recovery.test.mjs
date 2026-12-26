import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkerJournal } from "../dist/journal/sqlite.js";
import { classifyDispatch, maybeCrash, CrashWindowError, shouldResend } from "../dist/journal/recovery.js";
import { reconcileOrphanLocks } from "../dist/git/locks.js";

test("dispatch classification covers the five recovery states", () => {
  assert.equal(classifyDispatch({ journalState: "intent", hasNativeId: false, hasTerminalReceipt: false }), "never_started");
  assert.equal(classifyDispatch({ journalState: "succeeded", hasNativeId: true, hasTerminalReceipt: true }), "known_complete");
  assert.equal(classifyDispatch({ journalState: "dispatched", hasNativeId: true, hasTerminalReceipt: false, live: true }), "active");
  assert.equal(classifyDispatch({ journalState: "dispatched", hasNativeId: true, hasTerminalReceipt: false }), "interrupted");
  assert.equal(classifyDispatch({ journalState: "dispatched", hasNativeId: true, hasTerminalReceipt: false, gitReceiptWithoutServerAck: true }), "uncertain");
  assert.equal(classifyDispatch({ journalState: "dispatched", hasNativeId: true, hasTerminalReceipt: false, localEditsWithoutReceipt: true }), "uncertain");
  assert.equal(shouldResend("never_started"), true);
  assert.equal(shouldResend("uncertain"), false);
  assert.equal(shouldResend("interrupted"), false);
});

test("crash windows leave journal evidence without a second command", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-crash-"));
  const journal = new WorkerJournal(data);
  journal.startDispatch({
    commandId: "cmd-crash",
    dispatchId: "disp-crash",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "intent",
    receipt: null,
    startMarker: "intent:disp-crash",
  });
  assert.throws(() => maybeCrash("before_dispatch", { FIXTURE_CRASH_AT: "before_dispatch" }), CrashWindowError);
  assert.equal(journal.getDispatch("cmd-crash")?.state, "intent");
  assert.equal(classifyDispatch({
    journalState: journal.getDispatch("cmd-crash")?.state ?? null,
    hasNativeId: false,
    hasTerminalReceipt: false,
  }), "never_started");

  journal.markDispatchState("cmd-crash", "dispatched", { nativeId: "native-crash" });
  journal.rememberDispatchNative("disp-crash", "native-crash");
  assert.throws(() => maybeCrash("after_dispatch", { FIXTURE_CRASH_AT: "after_dispatch" }), CrashWindowError);
  assert.equal(classifyDispatch({
    journalState: "dispatched",
    hasNativeId: true,
    hasTerminalReceipt: false,
  }), "interrupted");

  journal.rememberGitReceipt({
    commandId: "cmd-crash",
    identity: "repo-a",
    resultingHead: "abc",
    success: true,
  });
  assert.throws(() => maybeCrash("after_commit", { FIXTURE_CRASH_AT: "after_commit" }), CrashWindowError);
  assert.equal(journal.getGitReceipt("cmd-crash", "repo-a")?.resultingHead, "abc");
  assert.equal(classifyDispatch({
    journalState: "dispatched",
    hasNativeId: true,
    hasTerminalReceipt: false,
    gitReceiptWithoutServerAck: true,
  }), "uncertain");

  journal.finishDispatch("cmd-crash", "succeeded", JSON.stringify({ eventId: "disp-crash", status: "succeeded" }));
  journal.enqueueEvent("disp-crash", { eventId: "disp-crash", status: "succeeded" });
  assert.throws(() => maybeCrash("before_ack", { FIXTURE_CRASH_AT: "before_ack" }), CrashWindowError);
  assert.equal(journal.pendingEvents().length, 1);
  journal.enqueueEvent("disp-crash", { eventId: "disp-crash", status: "succeeded" });
  assert.equal(journal.pendingEvents().length, 1);
  assert.equal(journal.completedReceipts()[0]?.classification, "known_complete");
  journal.close();
  rmSync(data, { recursive: true, force: true });
});

test("stale approval is not treated as a live interaction", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-stale-approval-"));
  const journal = new WorkerJournal(data);
  journal.rememberInteraction({
    nativeRequestId: "req-1",
    kind: "permission",
    method: "session/request_permission",
    nativeSessionId: "native-1",
    commandId: "cmd-1",
  });
  journal.markInteractionState("native-1", "req-1", "stale", "", "cmd-1");
  assert.equal(journal.interactionIsStale("cmd-1", "native-1", "req-1"), true);
  journal.rememberNativeSession({
    appSessionId: "session-1",
    nativeSessionId: "native-1",
    adapterVersion: "fixture",
    authIdentityRef: "fixture",
  });
  journal.forgetNativeSession("session-1");
  assert.equal(journal.nativeSession("session-1"), null);
  journal.close();
  rmSync(data, { recursive: true, force: true });
});

test("orphan lock stays until the git receipt is acknowledged", () => {
  const data = mkdtempSync(join(tmpdir(), "agentator-orphan-ack-"));
  const journal = new WorkerJournal(data);
  journal.startDispatch({
    commandId: "dead-ack",
    dispatchId: "d-ack",
    attempt: 1,
    fence: 1,
    scope: "workspace",
    state: "started",
    receipt: null,
  });
  journal.tryInsertRepoLock({
    identity: "repo-orphan",
    sessionId: "s",
    commandId: "dead-ack",
    turnId: "t",
    pid: 999999,
    epoch: 1,
  });
  journal.rememberGitReceipt({
    commandId: "dead-ack",
    identity: "repo-orphan",
    resultingHead: "def",
    success: true,
  });
  journal.finishDispatch("dead-ack", "succeeded", JSON.stringify({ status: "succeeded" }));
  const kept = reconcileOrphanLocks(journal);
  assert.equal(kept.kept.includes("repo-orphan"), true);
  journal.markGitReceiptAcked("dead-ack");
  const released = reconcileOrphanLocks(journal);
  assert.equal(released.released.includes("repo-orphan"), true);
  journal.close();
  rmSync(data, { recursive: true, force: true });
});
