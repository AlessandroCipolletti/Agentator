import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./redact.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidenceDir = resolve(root, "evidence");

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

function parseUsage(result) {
  return JSON.parse(result.stdout);
}

function summarizeResult(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    parsed = null;
  }
  const text = typeof parsed?.result === "string" ? parsed.result : typeof parsed?.text === "string" ? parsed.text : raw.stdout.slice(0, 500);
  return {
    exitCode: raw.code,
    parsed: Boolean(parsed),
    model: parsed?.model ?? parsed?.modelId ?? parsed?.primaryModelId ?? null,
    sessionId: parsed?.session_id ?? parsed?.sessionId ?? null,
    usage: parsed?.usage ?? parsed?.token_usage ?? null,
    cost: parsed?.cost ?? parsed?.billed ?? parsed?.chargedCents ?? null,
    textPreview: String(text).slice(0, 240),
    stderrPreview: raw.stderr.slice(0, 240),
  };
}

function classifyBilledAmount(cost) {
  if (cost === 0) return "zero";
  if (cost == null) return "unknown";
  if (typeof cost === "string" && cost.toLowerCase() === "pending") return "pending";
  if (typeof cost === "number" && Number.isFinite(cost)) return "reported";
  if (typeof cost === "object" && cost.chargedCents === 0) return "zero";
  if (typeof cost === "object" && cost.chargedCents == null) return "unknown";
  return "unknown";
}

const cwd = resolve(tmpdir(), `agentator-step01-${Date.now()}`);
await mkdir(cwd, { recursive: true });
const before = parseUsage(await run("grok", ["usage", "--json"]));
const startedAt = new Date().toISOString();
const smoke = await run(
  "grok",
  [
    "--no-auto-update",
    "--cwd",
    cwd,
    "--model",
    "grok-4.7",
    "--max-turns",
    "1",
    "--no-memory",
    "--disable-web-search",
    "--output-format",
    "json",
    "-p",
    "Reply with exactly STEP01_OK and nothing else. Do not use tools.",
  ],
  { cwd },
);
const finishedAt = new Date().toISOString();
const after = parseUsage(await run("grok", ["usage", "--json"]));
const result = summarizeResult(smoke);
let sessionUsage = null;
if (result.sessionId) {
  const session = await run("grok", ["usage", result.sessionId]);
  try {
    sessionUsage = JSON.parse(session.stdout);
  } catch {
    sessionUsage = { parseError: true, stderrPreview: session.stderr.slice(0, 240) };
  }
}
const billedAmount = result.cost ?? sessionUsage?.session?.cost ?? sessionUsage?.cost ?? null;
const evidence = redact({
  startedAt,
  finishedAt,
  cwd: "<temp>",
  modelRequested: "grok-4.7",
  auth: "cached grok login",
  xaiApiKeyPresent: Boolean(process.env.XAI_API_KEY),
  before,
  after,
  usedPercentDelta: Number(after.usedPercent) - Number(before.usedPercent),
  payAsYouGoUsedCentsDelta: Number(after.payAsYouGo?.usedCents ?? 0) - Number(before.payAsYouGo?.usedCents ?? 0),
  result,
  sessionUsage,
  billedAmount,
  billedAmountClass: classifyBilledAmount(billedAmount),
});

await mkdir(evidenceDir, { recursive: true });
await writeFile(resolve(evidenceDir, "smoke.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({
  exitCode: evidence.result.exitCode,
  textPreview: evidence.result.textPreview,
  sessionId: evidence.result.sessionId,
  model: evidence.sessionUsage?.session?.primaryModelId ?? evidence.result.model,
  usage: evidence.sessionUsage?.session ?? evidence.result.usage,
  billedAmountClass: evidence.billedAmountClass,
  usedPercentDelta: evidence.usedPercentDelta,
  paygDelta: evidence.payAsYouGoUsedCentsDelta,
  plan: after.plan,
}, null, 2));
if (evidence.result.exitCode !== 0) process.exit(evidence.result.exitCode ?? 1);
