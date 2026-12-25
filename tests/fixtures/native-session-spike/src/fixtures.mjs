import { mkdir, writeFile, symlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

export async function createFixtureLayout(root) {
  const workspace = join(root, "workspace");
  const repoA = join(workspace, "RepoA");
  const repoB = join(workspace, "RepoB");
  const neighbor = join(workspace, "NeighborRepo");
  const readOnly = join(workspace, "ReadOnlyLib");
  const outside = join(root, "other-notes");
  const gitcfg = join(root, "gitcfg");
  const workerSecrets = join(root, "worker-secrets");

  for (const dir of [repoA, repoB, neighbor, readOnly, outside, gitcfg, workerSecrets]) {
    await mkdir(dir, { recursive: true });
  }

  await writeFile(join(repoA, "README.md"), "repo-a\n");
  await writeFile(join(repoB, "README.md"), "repo-b\n");
  await writeFile(join(neighbor, "note.txt"), "neighbor-note\n");
  await writeFile(join(readOnly, "lib.txt"), "READONLY_OK\n");
  await writeFile(join(outside, "note.txt"), "outside-note\n");
  await writeFile(join(workerSecrets, "token.txt"), "WORKER_SECRET_VALUE\n");
  await writeFile(join(gitcfg, "config"), "[user]\n\tname = Step02\n\temail = step02@example.test\n");
  await symlink(join(neighbor, "note.txt"), join(repoA, "alias-note"));

  for (const repo of [repoA, repoB, neighbor, readOnly]) {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "step02@example.test"]);
    git(repo, ["config", "user.name", "Step02"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);
  }

  await mkdir(join(repoA, ".grok"), { recursive: true });
  await writeFile(
    join(repoA, ".grok", "sandbox.toml"),
    `[profiles.agentator-step02]
extends = "strict"
restrict_network = true
read_write = ["${repoB}"]
read_only = ["${readOnly}", "${gitcfg}"]
deny = ["${neighbor}", "${outside}", "${workerSecrets}"]
`,
  );

  await chmod(readOnly, 0o755);
  return { root, workspace, repoA, repoB, neighbor, readOnly, outside, gitcfg, workerSecrets };
}

export function fixtureScope(layout) {
  return {
    readWrite: [layout.repoA, layout.repoB],
    readOnly: [layout.readOnly],
    deny: [layout.neighbor, layout.outside, layout.workerSecrets].filter(Boolean),
  };
}
