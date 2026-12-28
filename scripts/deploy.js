import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "basic-ftp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env.deploy");
const stageRoot = path.join(root, ".deploy-stage");
const publicStage = path.join(stageRoot, "public");
const privateStage = path.join(stageRoot, "private");

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const loadEnvFile = (filePath) => {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
};

const readSecure = () => {
  const raw = (process.env.FTP_SECURE || "false").trim().toLowerCase();
  if (raw === "false" || raw === "") return false;
  if (raw === "true" || raw === "explicit") return true;
  if (raw === "implicit") return "implicit";
  fail("FTP_SECURE must be false, true, or implicit.");
};

const readRemoteDir = (value, label) => {
  const raw = (value || "").trim().replace(/\\/g, "/");
  const parts = raw.split("/").filter(Boolean);
  if (!raw || raw === "/" || parts.length === 0 || parts.some((part) => part === "." || part === "..")) {
    fail(`${label} must be a specific folder, not the FTP root.`);
  }
  return `${raw.startsWith("/") ? "/" : ""}${parts.join("/")}`;
};

const readParallel = () => {
  const raw = (process.env.FTP_PARALLEL || "4").trim();
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 8) {
    fail("FTP_PARALLEL must be an integer from 1 to 8.");
  }
  return value;
};

const publicPathFromRemote = (remoteDir) => {
  const explicit = (process.env.FTP_PUBLIC_PATH || "").trim();
  if (explicit) {
    const normalized = `/${explicit.replace(/^\/+|\/+$/g, "")}/`.replace(/^\/\/$/, "/");
    return normalized === "//" ? "/" : normalized;
  }
  const parts = remoteDir.replace(/^\/+/, "").split("/").filter(Boolean);
  const publicIndex = parts.indexOf("public_html");
  const visible = publicIndex >= 0 ? parts.slice(publicIndex + 1) : parts;
  if (visible.length === 0) return "/";
  return `/${visible.join("/")}/`;
};

const run = (command, args, extraEnv = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...extraEnv } });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

const copyDir = (from, to, skip = new Set()) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(source, target, skip);
    else if (entry.isFile()) fs.copyFileSync(source, target);
  }
};

const writePublicHtaccess = (publicBase) => {
  const rewriteBase = publicBase === "/" ? "/" : publicBase.replace(/\/$/, "");
  const body = `Options -Indexes
DirectoryIndex index.html index.php
<FilesMatch "^\\.">
  Require all denied
</FilesMatch>
<Files "router.php">
  Require all denied
</Files>
<FilesMatch "\\.(phtml|phar)$">
  Require all denied
</FilesMatch>
<IfModule mod_headers.c>
  Header set X-Content-Type-Options "nosniff"
  Header set X-Frame-Options "DENY"
  Header set Referrer-Policy "no-referrer"
  Header set Permissions-Policy "camera=(), microphone=(self), geolocation=()"
  Header set Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
</IfModule>
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase ${rewriteBase}
  RewriteRule ^(?:src|vendor|migrations|bin|storage|logs|backups)(?:/|$) - [R=404,L]
  RewriteCond %{REQUEST_FILENAME} -f [OR]
  RewriteCond %{REQUEST_FILENAME} -d
  RewriteRule ^ - [L]
  RewriteRule ^api/ index.php [L]
  RewriteRule ^ index.html [L]
</IfModule>
`;
  fs.writeFileSync(path.join(publicStage, ".htaccess"), body);
};

const build = (publicBase) => {
  run("composer", ["install", "--working-dir=apps/server", "--no-dev", "--optimize-autoloader", "--no-interaction"]);
  run("pnpm", ["build:web"], { AGENTATOR_BASE: publicBase });
  run("composer", ["install", "--working-dir=apps/server", "--no-interaction"]);
  if (!fs.existsSync(path.join(root, "apps/web/dist/index.html"))) {
    fail("Build finished without apps/web/dist/index.html.");
  }
};

const stage = (publicBase) => {
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(publicStage, { recursive: true });
  fs.mkdirSync(path.join(privateStage, "public"), { recursive: true });
  copyDir(path.join(root, "apps/web/dist"), publicStage);
  fs.copyFileSync(path.join(root, "apps/server/public/index.php"), path.join(publicStage, "index.php"));
  writePublicHtaccess(publicBase);
  copyDir(path.join(root, "apps/server/src"), path.join(privateStage, "src"));
  copyDir(path.join(root, "apps/server/vendor"), path.join(privateStage, "vendor"));
  copyDir(path.join(root, "apps/server/migrations"), path.join(privateStage, "migrations"));
  copyDir(path.join(root, "apps/server/bin"), path.join(privateStage, "bin"));
  fs.copyFileSync(path.join(root, "apps/server/composer.json"), path.join(privateStage, "composer.json"));
  fs.writeFileSync(path.join(privateStage, "public/.keep"), "");
  fs.writeFileSync(
    path.join(privateStage, ".htaccess"),
    `<IfModule mod_authz_core.c>
  Require all denied
</IfModule>
<IfModule !mod_authz_core.c>
  Deny from all
</IfModule>
`,
  );
};

const connect = async (options) => {
  const client = new Client(120_000);
  await client.access(options);
  return client;
};

const listEntries = async (client) =>
  (await client.list()).filter((entry) => entry.name && entry.name !== "." && entry.name !== "..");

const deleteEntry = async (client, entry) => {
  if (entry.isDirectory) {
    await client.removeDir(entry.name);
    return;
  }
  try {
    await client.remove(entry.name);
  } catch {
    await client.removeDir(entry.name);
  }
};

const emptyWorkingDir = async (client, remotePath) => {
  console.log(`Emptying ${remotePath}`);
  let removed = 0;
  for (let pass = 0; pass < 8; pass++) {
    const entries = await listEntries(client);
    if (entries.length === 0) {
      console.log(`Removed ${removed} items from ${remotePath}`);
      return;
    }
    for (const entry of entries) {
      console.log(`delete ${entry.name}`);
      await deleteEntry(client, entry);
      removed++;
    }
  }
  const left = await listEntries(client);
  if (left.length > 0) {
    fail(`Could not empty ${remotePath}. Remaining: ${left.map((entry) => entry.name).join(", ")}`);
  }
};

const collectFiles = (dir, prefix = "") => {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const remote = prefix ? `${prefix}/${entry.name}` : entry.name;
    const local = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(local, remote));
    else if (entry.isFile()) files.push({ local, remote });
  }
  return files;
};

const ensureRemoteDirs = async (client, remotePath, files) => {
  const dirs = [...new Set(files.map((file) => path.posix.dirname(file.remote)).filter((dir) => dir !== "."))].sort(
    (a, b) => a.split("/").length - b.split("/").length,
  );
  for (const dir of dirs) {
    await client.cd(remotePath);
    await client.ensureDir(dir);
  }
  await client.cd(remotePath);
};

const uploadFiles = async (options, remotePath, files, parallel) => {
  const workers = Math.min(parallel, Math.max(files.length, 1));
  let cursor = 0;
  let done = 0;
  console.log(`Uploading ${files.length} files, ${workers} at a time`);

  const worker = async () => {
    const client = await connect(options);
    let cwd = "";
    try {
      while (cursor < files.length) {
        const file = files[cursor++];
        const parent = path.posix.dirname(file.remote);
        const targetDir = parent === "." ? remotePath : path.posix.join(remotePath, parent);
        if (cwd !== targetDir) {
          await client.cd(targetDir);
          cwd = targetDir;
        }
        await client.uploadFrom(file.local, path.posix.basename(file.remote));
        done++;
        console.log(`upload ${done}/${files.length} ${file.remote}`);
      }
    } finally {
      client.close();
    }
  };

  await Promise.all(Array.from({ length: workers }, () => worker()));
};

const remoteHasEnv = async (client) => {
  const entries = await listEntries(client);
  return entries.some((entry) => entry.name === ".env");
};

const replacePrivateCodeDirs = async (client, remotePath) => {
  await client.cd(remotePath);
  const entries = await listEntries(client);
  for (const name of ["src", "vendor", "migrations", "bin", "public"]) {
    const entry = entries.find((item) => item.name === name);
    if (!entry) continue;
    console.log(`delete private ${name}`);
    await deleteEntry(client, entry);
  }
};

const uploadPrivateEnvIfMissing = async (client, remotePath) => {
  const localEnv = path.join(root, ".env.production");
  await client.cd(remotePath);
  if (await remoteHasEnv(client)) {
    console.log("Keeping the existing private .env on the server.");
    return true;
  }
  if (!fs.existsSync(localEnv)) {
    console.warn("No private .env is on the server yet. Create agentator-private/.env or add a local .env.production before the API can start.");
    return false;
  }
  await client.uploadFrom(localEnv, ".env");
  console.log("Uploaded .env.production as the private server .env.");
  return true;
};

const upload = async ({ host, port, user, password, secure, remoteDir, privateDir, parallel }) => {
  const options = { host, port, user, password, secure };
  const client = await connect(options);
  let remotePath;
  let privatePath;
  let publicFiles;
  let privateFiles;
  try {
    const loginHome = await client.pwd();
    await client.ensureDir(remoteDir);
    remotePath = await client.pwd();
    if (remotePath === "/") fail("Refusing to replace the FTP root.");
    await emptyWorkingDir(client, remotePath);
    publicFiles = collectFiles(publicStage);
    await ensureRemoteDirs(client, remotePath, publicFiles);

    await client.cd(loginHome);
    await client.ensureDir(privateDir);
    privatePath = await client.pwd();
    if (privatePath === "/") fail("Refusing to write private files into the FTP root.");
    if (privatePath === remotePath || privatePath.startsWith(`${remotePath}/`)) {
      fail("FTP_PRIVATE_DIR must stay outside the public web folder.");
    }
    await replacePrivateCodeDirs(client, privatePath);
    privateFiles = collectFiles(privateStage);
    await ensureRemoteDirs(client, privatePath, privateFiles);
    await uploadPrivateEnvIfMissing(client, privatePath);
  } finally {
    client.close();
  }
  await uploadFiles(options, remotePath, publicFiles, parallel);
  await uploadFiles(options, privatePath, privateFiles, parallel);
  console.log(`Deployed public files to ${host}${remotePath}`);
  console.log(`Deployed private files to ${host}${privatePath}`);
};

loadEnvFile(envFile);

const host = process.env.FTP_HOST?.trim();
const user = process.env.FTP_USER?.trim();
const password = process.env.FTP_PASSWORD ?? "";
const port = Number(process.env.FTP_PORT || 21);
const secure = readSecure();
const parallel = readParallel();
const remoteDir = process.env.FTP_REMOTE_DIR?.trim() ? readRemoteDir(process.env.FTP_REMOTE_DIR, "FTP_REMOTE_DIR") : "";
const privateDir = process.env.FTP_PRIVATE_DIR?.trim()
  ? readRemoteDir(process.env.FTP_PRIVATE_DIR, "FTP_PRIVATE_DIR")
  : "agentator-private";

if (!host || !user || !password || !remoteDir || !Number.isInteger(port) || port <= 0) {
  fail(
    "Missing FTP settings. Copy .env.deploy.example to .env.deploy and fill in the server login. That file stays on this machine and is not committed.",
  );
}

const publicBase = publicPathFromRemote(remoteDir);
build(publicBase);
stage(publicBase);
await upload({ host, port, user, password, secure, remoteDir, privateDir, parallel });
