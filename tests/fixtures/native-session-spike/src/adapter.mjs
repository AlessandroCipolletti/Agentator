import { spawn } from "node:child_process";
import { summarizeTurn } from "./redact.mjs";

export function runGrok(args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("grok", ["--no-auto-update", "--no-memory", "--disable-web-search", ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...(options.env ?? {}) },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
      resolvePromise({
        code,
        stdout,
        stderr,
        parsed,
        summary: summarizeTurn(parsed),
      });
    });
  });
}

export function headlessArgs({ cwd, prompt, sessionId, resume, model, sandbox, permissionMode, maxTurns = 1 }) {
  const args = ["--cwd", cwd, "--model", model ?? "grok-4.7", "--max-turns", String(maxTurns), "--output-format", "json"];
  if (sessionId) args.push("--session-id", sessionId);
  if (resume) args.push("--resume", resume);
  if (sandbox) args.push("--sandbox", sandbox);
  if (permissionMode) args.push("--permission-mode", permissionMode);
  args.push("-p", prompt);
  return args;
}

export function buildTurnInput({
  appSessionId,
  nativeSessionId,
  credentialRef,
  scope,
  prompt,
  attachments = [],
  model = "grok-4.7",
  mode = "agent",
  dispatchId,
  permissionPolicy = "deny-by-default",
}) {
  if (!appSessionId || !dispatchId || !scope) {
    throw new Error("turn input requires immutable app id, dispatch id, and canonical scope");
  }
  return {
    appSessionId,
    nativeSessionId: nativeSessionId ?? null,
    credentialRef: credentialRef ?? "cached-grok-login",
    scope,
    prompt,
    attachments,
    model,
    mode,
    dispatchId,
    permissionPolicy,
  };
}

export function normalizeTurn(parsed, extras = {}) {
  const summary = summarizeTurn(parsed) ?? {};
  const stopReason = summary.stopReason ?? extras.stopReason ?? null;
  let outcome = "turn_failed";
  if (stopReason === "end_turn") outcome = "turn_succeeded";
  else if (stopReason === "cancelled") outcome = "turn_cancelled";
  else if (!stopReason || stopReason === "max_turn_requests") outcome = "turn_uncertain";
  return {
    events: [
      { type: "turn_started", dispatchId: extras.dispatchId ?? null },
      { type: "final_response", text: summary.result ?? null },
      { type: "usage_reported", usage: summary.usage ?? null },
      { type: outcome, stopReason, sessionId: summary.sessionId ?? null, requestId: summary.requestId ?? null },
    ],
    summary,
    outcome,
  };
}
