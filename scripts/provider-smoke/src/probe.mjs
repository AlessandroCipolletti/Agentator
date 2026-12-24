import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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

async function probeAcp() {
  return new Promise((resolvePromise) => {
    const child = spawn("grok", ["--no-auto-update", "agent", "stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    const messages = [];
    const timer = setTimeout(() => finish({ timedOut: true }), 15000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          messages.push(JSON.parse(line));
        } catch {
          messages.push({ unparsed: true });
        }
      }
      if (messages.some((message) => message.id === 1 && (message.result || message.error))) {
        finish({ timedOut: false });
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        },
      })}\n`,
    );
    function finish(meta) {
      clearTimeout(timer);
      child.kill();
      const result = messages.find((message) => message.id === 1);
      const init = result?.result ?? null;
      const models = init?._meta?.models ?? init?._meta?.availableModels ?? [];
      resolvePromise({
        ...meta,
        messageCount: messages.length,
        notificationMethods: [...new Set(messages.map((message) => message.method).filter(Boolean))],
        initialize: init
          ? {
              protocolVersion: init.protocolVersion ?? null,
              agentVersion: init._meta?.agentVersion ?? null,
              defaultAuthMethodId: init._meta?.defaultAuthMethodId ?? null,
              authMethods: (init.authMethods ?? []).map((method) => method.id),
              loadSession: init.agentCapabilities?.loadSession ?? null,
              sessionCapabilities: init.agentCapabilities?.sessionCapabilities ?? null,
              promptCapabilities: init.agentCapabilities?.promptCapabilities ?? null,
              availableCommands: (init._meta?.availableCommands ?? []).map((command) => command.name),
              advertisedModels: Array.isArray(models)
                ? models.map((model) => ({
                    id: model.id ?? model.modelId ?? null,
                    name: model.name ?? null,
                  }))
                : [],
            }
          : result?.error
            ? { error: redact(result.error) }
            : null,
      });
    }
  });
}

const [version, about, models, usage, sdkPackage] = await Promise.all([
  run("grok", ["version"]),
  run("grok", ["about"]),
  run("grok", ["models"]),
  run("grok", ["usage", "--json"]),
  readFile(resolve(root, "node_modules/@cursor/sdk/package.json"), "utf8").then((raw) => {
    const pkg = JSON.parse(raw);
    return { name: pkg.name, version: pkg.version, type: pkg.type ?? null, main: pkg.main ?? null, types: pkg.types ?? null, engines: pkg.engines ?? null };
  }),
]);

const evidence = redact({
  capturedAt: new Date().toISOString(),
  node: process.version,
  grok: {
    version: version.stdout.trim(),
    versionExit: version.code,
    about: about.stdout.trim(),
    models: models.stdout.trim().split("\n").slice(0, 12),
    usage: JSON.parse(usage.stdout),
  },
  sdk: sdkPackage,
  acp: await probeAcp(),
});

await mkdir(evidenceDir, { recursive: true });
await writeFile(resolve(evidenceDir, "probe.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({ ok: true, grok: evidence.grok.version, sdk: evidence.sdk, usageStatus: evidence.grok.usage.status }, null, 2));
