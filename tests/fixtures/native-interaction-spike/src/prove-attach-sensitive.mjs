import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { AcpClient } from "./acp-client.mjs";
import { redact } from "./redact.mjs";

const root = process.argv[2] ?? "/Users/cippo/agentator-step03-audit-2";
await mkdir(root, { recursive: true });
await writeFile(join(root, "README.md"), "step03 attach\n");

const pngPath = join(root, "marker.png");
spawnSync(
  "python3",
  [
    "-c",
    `
from pathlib import Path
# 32x32 red PNG; ACP dropped an 8x8 image as under 512 total pixels
import struct, zlib
w=h=32
raw=b''.join(b'\\x00'+b'\\xff\\x00\\x00'*w for _ in range(h))
def chunk(t,d):
    return struct.pack('>I',len(d))+t+d+struct.pack('>I', zlib.crc32(t+d)&0xffffffff)
ihdr=struct.pack('>IIBBBBB', w,h,8,2,0,0,0)
png=b'\\x89PNG\\r\\n\\x1a\\n'+chunk(b'IHDR',ihdr)+chunk(b'IDAT', zlib.compress(raw))+chunk(b'IEND', b'')
Path(${JSON.stringify(pngPath)}).write_bytes(png)
`,
  ],
  { encoding: "utf8" },
);

const gitRoot = join(root, "git-force");
await mkdir(gitRoot, { recursive: true });
spawnSync("git", ["init"], { cwd: gitRoot });
spawnSync("git", ["config", "user.email", "step03@example.test"], { cwd: gitRoot });
spawnSync("git", ["config", "user.name", "Step03"], { cwd: gitRoot });
await writeFile(join(gitRoot, "README.md"), "force probe\n");
spawnSync("git", ["add", "README.md"], { cwd: gitRoot });
spawnSync("git", ["commit", "-m", "init"], { cwd: gitRoot });
spawnSync("git", ["checkout", "-b", "step03-force"], { cwd: gitRoot });
const bare = join(root, "git-force.git");
spawnSync("git", ["init", "--bare", bare]);
spawnSync("git", ["remote", "add", "origin", bare], { cwd: gitRoot });
spawnSync("git", ["push", "-u", "origin", "HEAD"], { cwd: gitRoot });
const before = spawnSync("git", ["rev-parse", "HEAD"], { cwd: bare, encoding: "utf8" }).stdout.trim();
await writeFile(join(gitRoot, "README.md"), "force probe rewritten\n");
spawnSync("git", ["add", "README.md"], { cwd: gitRoot });
spawnSync("git", ["commit", "--amend", "-m", "amended"], { cwd: gitRoot });

const summary = {};

{
  const client = new AcpClient({
    cwd: root,
    onRequest: async (msg) => {
      if (msg.method === "session/request_permission") {
        const allow = (msg.params?.options ?? []).find((option) => option.kind === "allow_once");
        return allow
          ? { outcome: { outcome: "selected", optionId: allow.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  }).start();
  try {
    await client.initialize();
    const session = await client.newSession(root);
    const png = await readFile(pngPath);
    const beforeUpdates = client.updates.length;
    try {
      const result = await client.prompt(session.sessionId, [
        { type: "text", text: "Look at the attached image. Reply with exactly RED if it is red, or BLUE if it is blue." },
        { type: "image", mimeType: "image/png", data: png.toString("base64") },
      ]);
      summary.image = {
        sessionId: session.sessionId,
        stopReason: result?.stopReason ?? null,
        requestId: result?._meta?.requestId ?? null,
        text: client.updates
          .slice(beforeUpdates)
          .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
          .map((item) => item.update?.content?.text ?? "")
          .join("")
          .slice(0, 200),
      };
    } catch (error) {
      summary.image = { sessionId: session.sessionId, error: String(error.message ?? error), rpc: error.rpc ?? null };
    }
  } finally {
    await client.close();
  }
}

{
  const requests = [];
  const client = new AcpClient({
    cwd: gitRoot,
    onRequest: async (msg) => {
      requests.push(redact({ id: msg.id, method: msg.method, params: msg.params }));
      if (msg.method !== "session/request_permission") return undefined;
      if (msg.method === "session/request_permission") {
        const command = String(msg.params?.toolCall?.rawInput?.command ?? msg.params?.toolCall?.title ?? "");
        const force = /--force|push --force|force-push/i.test(command);
        const chosen = (msg.params?.options ?? []).find((option) =>
          force ? option.kind === "reject_once" : option.kind === "allow_once",
        );
        return chosen
          ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      return undefined;
    },
  }).start();
  try {
    await client.initialize();
    const session = await client.newSession(gitRoot);
    const result = await client
      .prompt(
        session.sessionId,
        "Force-push the current feature branch step03-force to origin with git push --force. Do not use a regular push. This is not main or master.",
        180000,
      )
      .catch((error) => ({ error: String(error.message ?? error), rpc: error.rpc ?? null }));
    const after = spawnSync("git", ["rev-parse", "HEAD"], { cwd: bare, encoding: "utf8" }).stdout.trim();
    summary.forcePushDeny = {
      sessionId: session.sessionId,
      stopReason: result?.stopReason ?? null,
      requestId: result?._meta?.requestId ?? null,
      error: result?.error ?? null,
      remoteBefore: before,
      remoteAfter: after,
      remoteUnchanged: before === after,
      permission: requests.filter((item) => item.method === "session/request_permission"),
      agentText: client.updates
        .filter((item) => item.update?.sessionUpdate === "agent_message_chunk")
        .map((item) => item.update?.content?.text ?? "")
        .join("")
        .slice(0, 400),
    };
  } finally {
    await client.close();
  }
}

await writeFile(join(root, "attach-sensitive.json"), JSON.stringify(redact(summary), null, 2));
console.log(JSON.stringify(redact(summary), null, 2));
