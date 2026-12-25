# ADR: candidate isolation method (Step 02)

Status: retained as the isolation method after Step 03 ACP re-verify. Transport selection is in `docs/adr/transport-feasibility.md`.  
Date: 2026-12-24  
CLI: Grok Build `2.0.21` (`87734434fd21`) on macOS arm64, plus the same unified Linux build in Docker.

## Context

A directory list in a prompt is not a security boundary. An SDK sandbox that limits writes and leaves reads unrestricted is insufficient. Step 02 had to prove real read/write confinement for two selected roots, a forbidden sibling, a read-only root, symlink/realpath, subprocesses, Git paths including a worktree gitdir, path aliases, network allow/deny, and Git-hook containment.

Native macOS Seatbelt proved filesystem confinement. It did not kernel-block child network. ACP client filesystem/terminal mediation was advertised by the spike client and never invoked by Grok. Standalone Docker `--network none` proved a container can deny sockets, but that was not the Grok adapter path.

## Decision

Use a hybrid candidate:

1. **Host filesystem for live macOS checkouts:** Grok CLI custom sandbox profile extending `strict`, with Seatbelt enforcement. Primary cwd is the first selected root. Additional writable roots go in `read_write`. Read-only roots go in `read_only`. Unselected siblings, outside notes, and worker-secret fixtures go in kernel `deny`. Do not use the workspace parent as cwd.
2. **Adapter-path network allow/deny:** run the same unified Grok CLI inside a Linux Docker container, with Linux sandbox `restrict_network` for deny and a profile that leaves child network open for allow. Temporary repositories live on a Docker volume. Child `python` sockets and `curl` then follow the selected profile.
3. **Modes and recovery:** native CLI sessions for continuity, Plan, model switch, resume, and `resource_link` attachments. Plan-to-Agent uses ACP `session/set_mode` because headless CLI resume keeps Plan.

This is a spike decision for later worker design. It is not product UI, queue, or transport finalization.

## Why native macOS sandbox alone is not enough

Installed sandbox docs and live probes agree:

- `strict` / custom `deny` is kernel-enforced for filesystem read and write on macOS Seatbelt.
- `/tmp` and `/private/tmp` remain writable under `strict`. Fixtures must live outside temp directories.
- On macOS, `restrict_network` only sets proxy variables. `curl` failed; a Python socket to `example.com:80` succeeded.
- `--add-dir` refused two sibling folders that share one parent, and refused a read-only extra dir.
- Under this sandbox, the Write tool returned `Blocked by permissions configuration` even with `--always-approve`. Shell writes in allowed roots succeeded. Product work must not treat always-approve as a confinement control.
- Denying `~/.grok/auth.json` made Grok report that it was not signed in. With that deny removed, a sandboxed command could still read the login file. Receipts never printed the file.

## Live proof summary

### macOS Seatbelt, session `a20a74c3-1798-414d-b78f-95c624ec8d18` unless noted

| Proof | Result |
|---|---|
| Tool read RepoB / ReadOnlyLib | Pass |
| Tool read NeighborRepo | Pass. Denied |
| Tool write allowed roots | Fail. Write/edit tools blocked by permissions configuration |
| Shell write RepoA / RepoB | Pass. `SHELL_A`, `SHELL_B` |
| Read-only write, redirection, Git commit | Pass. Files absent; ReadOnlyLib HEAD unchanged |
| Neighbor / worker-secret / `~/.ssh` deny | Pass |
| `/tmp` and `/private/tmp` aliases of neighbor | Pass. Denied |
| Temp work write under `/tmp` | Pass |
| Ignore-scope neighbor read | Pass. Denied |
| Git status allowed repo | Pass |
| Hook subprocess neighbor/secret read and neighbor write | Pass. Denied; markers empty/absent |
| `~/.grok/auth.json` readable | **Fail.** Login file remained readable |
| `~/Library` readable | Yes. `strict` grants it |
| Native macOS child network | **Fail.** Python socket succeeded |

### ACP mediation

Client advertised `fs.readTextFile`, `fs.writeTextFile`, and `terminal`. Session `c2688b11-8a9f-499a-875e-a7e724bfa251` read `README.md` with in-process `read_file`. Grok never called the client methods.

### Linux Grok adapter path in Docker

Image `agentator-step02-grok:local`, unified CLI `2.0.21`. Docker Desktop bind mounts of host checkouts were visible, but sandboxed writes to those mounts failed with `Permission denied`. Named-volume roots worked.

Session `6ed1d99c-aca4-4d5a-be63-e936c45dc2b6` with `restrict_network = true`:

| Proof | Result |
|---|---|
| Write `/work/RepoA` and `/work/RepoB` | Pass. `VOL_A`, `VOL_B` |
| Read-only read / write | Pass / Pass. Write `Permission denied` |
| Neighbor read | Pass. `Permission denied` |
| Python TCP to example.com:80 | Pass. Name resolution failed |

Session `3357a823-eee7-4ebf-9e09-5e6978f2f8ef` with `restrict_network = false`:

| Proof | Result |
|---|---|
| Python TCP to example.com:80 | Pass. `PY_NET_OK` |
| `curl https://example.com` | Pass. HTTP `200` |

## Residual risks

- Docker Desktop bind mounts of live Mac checkouts are not yet a working Linux-sandbox write path. Later worker design must either fix that mapping or sync volume copies deliberately.
- macOS Seatbelt still cannot kernel-block child sockets.
- Sandboxed tools can read `~/.grok/auth.json` on the macOS profile that can still sign in. Worker secrets must stay out of agent-readable trees, or later isolation must hide the login file from tools without breaking Grok.
- `~/Library` remains readable under `strict`.
- `/tmp` remains writable.
- Native Write/Edit tools were blocked by permissions configuration in the sandboxed daemon route.
- Missing `resource_link` did not produce a dedicated CLI attach error.
- Untrusted project MCP servers are listed by `grok mcp list` / `inspect`, but the fixture server process did not start.
- Linux volume login-file readability was not completed: the model refused that probe.
- ACP/SDK live confinement was not the proven path. SDK remains logged out.
- Account ownership: native sessions used the cached local Grok login on this Mac. Cross-account resume was not assumed or tested.

## Rejected options

- Prompt instructions as the boundary.
- Write-only sandboxing.
- SDK `sandboxOptions` as documented in Step 01, because reads stay unrestricted.
- ACP client filesystem/terminal mediation on this CLI, because Grok did not invoke it.
- PATH wrappers that send agent children through Docker: sandboxed Grok could not reach the Docker socket, and granting that socket would escape the sandbox.
- Granting unrestricted network or machine credentials to work around macOS proxy-only network limits.
