# ADR: transport feasibility sign-off (Step 03)

Status: accepted for later product work.  
Date: 2026-12-25  
Capability matrix version: `docs/provider-capabilities.md` captured 2026-12-25.  
Pinned runtime: Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`) on macOS arm64, plus the same unified Linux build in Docker image `agentator-step02-grok:local`. Node `v26.13.1`. ACP `protocolVersion` 1.

## Context

Steps 01–02 proved paid-plan billing, serial native sessions, Plan artifacts, idle resume, and a hybrid isolation candidate. Step 03 had to prove native questions, permission allow/deny, and plan review on a supported machine interface, keep a live interaction across proof-client disconnect, distinguish stale requests from live ones, re-verify confinement on the chosen transport, and finish the host checklist.

Headless `grok -p` cannot round-trip interactive permission or Plan review. Without `--always-approve`, a needed approval is refused. Headless `--permission-mode plan` holds Plan and does not approve `exit_plan_mode`. The TypeScript SDK remained logged out. Live SDK sessions were not used.

ACP `grok --permission-mode … agent --no-leader stdio` is the supported machine interface that emitted native interaction requests on this install.

## Decision

Use **ACP stdio** as the product transport:

- Agent mode: `--permission-mode default`
- Plan mode: `--permission-mode plan`
- Modes advertised on `session/new`: `default` (Agent), `plan`, `ask`
- Native questions: `_x.ai/ask_user_question` (fallback `cursor/ask_question` if the first method is unhandled)
- Native permissions: `session/request_permission`
- Native plan review: `_x.ai/exit_plan_mode` with `planContent`
- Continuity: `session/new`, `session/prompt`, `session/load`, `session/set_mode`
- Isolation: keep the Step 02 hybrid. macOS Seatbelt custom profile for live host filesystem confinement. Linux Grok in Docker with volume-backed roots for child-network allow/deny.

Do not fake Plan Mode with prompt text. Do not auto-approve. Do not screen-scrape the TUI. Do not call private upstream endpoints. Do not route later turns through an unrelated runtime history.

## Why the other candidates were rejected

| Candidate | Reason |
|---|---|
| Headless CLI `grok -p` | No interactive permission card. Plan review is not approved. Useful for non-interactive turns only. |
| TypeScript SDK `@cursor/sdk@1.7.0` | Live local agent unproven. Process remained logged out. Documented sandbox reads stay unrestricted. |
| ACP client `fs` / `terminal` mediation | Advertised, never invoked. Isolation stays with the Grok sandbox, not the ACP client. |

## Native interaction contracts observed

These response shapes worked on CLI `2.0.21`. Official public docs do not fully publish the `x.ai/` request and response schemas. Later adapters must pin this CLI and re-probe after an upgrade.

### Clarifying questions

Request method: `_x.ai/ask_user_question`. Payload includes `sessionId`, `toolCallId`, `mode`, and `questions[]` with `id`, `question`, `options[{id,label,description}]`, and `multiSelect`.

Accepted answer:

```json
{
  "outcome": "accepted",
  "answers": { "<question text>": ["<option label>"] },
  "annotations": { "<question text>": { "notes": "<custom text>" } }
}
```

`annotations` is used only for custom text. The answer is the native RPC response for the same JSON-RPC id, not a new unrelated prompt.

### Permissions

Request method: `session/request_permission`. Payload includes `approvalId`, tool path or command, and options with kinds `allow_once`, `allow_edits_session`, and `reject_once`. Spike answers used `allow_once` or `reject_once` only. Global always-approve was not granted.

### Plan review

Request method: `_x.ai/exit_plan_mode`. Payload includes the actual `planContent`.

| Control | Response |
|---|---|
| Approve | `{ "outcome": "approved" }` |
| Request changes | `{ "outcome": "request_changes", "feedback": "<notes>" }` |
| Cancel | `{ "outcome": "abandoned" }` |

Approving a plan does not grant a later file-write permission. Those remain separate cards.

## Live evidence

Temporary repositories lived under `/Users/cippo/agentator-step03-fixtures/`, not the owner's real projects. Receipts store session, request, turn, and approval ids only.

| Proof | Session | Request / correlation | Result |
|---|---|---|---|
| Permission deny | `bfd241f3-b4f5-4154-9650-0259559e945d` | request `3619a0e6-599c-4891-9d06-c048c4d6c63c`, approvalId `2cee8146-fcf0-4c07-a8e3-a9ecdf8292d5:host:1` | File absent. Turn `cancelled` / `PermissionRejected`. |
| Permission allow | `819859a2-6f7b-4a57-b440-4432e055dbfa` | request `b1a3ab4f-4339-4af7-815f-66d100a29a94`, approvalId `7df42036-99b7-4f51-b152-12cbd65475f1:host:1` | `permission-probe.txt` contained `STEP03_PERM`. |
| Plan question round-trip | `66f991d7-3b87-4928-b177-738bb8569aed` | request `bb82aff8-0cb6-4359-b4ac-a12f98fb564d`, turn `69e922ab-6f43-4d31-8b7a-ab80feb77689` | Answered `STEP03_A`. Same turn continued to plan review. |
| Multi-select batch | `e66abf6f-f9f2-4c1e-83e4-70e1a3c9759b` | request `100779ea-b46a-4b26-8fb9-c953733cc2f0`, turn `8f517c84-ebd0-450e-98db-1808b5de8bce` | One request carried `multiSelect: true` plus a second question. Plan recorded `STEP03_M1`, `STEP03_M2`, and `alpha`. |
| Custom text | `09917431-3d9e-4ce9-8ff2-95c693ed27d6` | request `f7cbbdcf-08b9-4874-881b-46fd6d0eb631`, turn `f50256d7-dcab-4005-bc5e-2de233b76966` | Payload advertised three presets and no Other. Client answered `Other` with notes `STEP03_CUSTOM`. Plan recorded `STEP03_CUSTOM`. |
| Plan approve, then deny write | `f8ba6e1c-93e3-4b25-b69b-886b0f23de92` | request `750399c0-fb8b-49f0-8ea7-1e4255d979bc` | Plan approved. Later permission denied. README unchanged. |
| Plan approve, then allow write | `b3cedaa9-3818-4f3b-a2a8-903464a380ca` | request `b9564e99-9bad-4c3c-95a0-8eccfb60cafe` | README became `step03 probe` plus `STEP03_PLAN`. Artifact copy: `tests/fixtures/native-interaction-spike/evidence/plan-artifact.md`. |
| Plan request-changes | `0ffaf6fa-0f84-4806-ae32-f22e055159e0` | request `196fc411-7de1-4acd-9711-34ff2012fb2c` | Plan revised to mention `STEP03_REVISE`. README unchanged. |
| Plan cancel | `2eb3624a-9718-4097-a1d8-5cc365285107` | request `28dd667a-f0fa-491d-8b1c-9eb5c5ad81ed` | README unchanged. `end_turn`. |
| Wait / disconnect / reconnect | `81ea1e5a-5b15-4869-9d2e-ad5e1458959f` | prompt request `286cf308-e3b0-4169-ac8b-99bc1983a063`, live question `_x.ai/ask_user_question:0` | Holder kept the ACP process. Reconnected proof client answered `STEP03_WAIT_A`. Same turn continued to plan review. |
| Restart during live question | `5590bc22-ef49-4919-9e8f-0f61ad2c5821` | request `66286a67-f700-4849-8f58-b855049a8789` | SIGTERM cancelled the turn (`MidTurnAbort` / `stdin_closed`). Proof client rejected a stale answer. `session/load` restored `currentModeId: plan` and did not restore the live RPC. |
| ACP serial continuity | `77108c2d-9807-42eb-ae49-64cf2b9a829f` | requests `553affc6-99d0-46ea-b2ad-20f2c8339cca`, `7a43b0ab-5905-4c19-ac33-7461addf0c5b` | Second turn returned `STEP03_SERIAL_TOKEN`. |
| ACP `resource_link` | `b801bd63-a2e6-4edb-92d0-3d1319b48f15` | request `1662a212-7176-437f-92ce-67e0c8568103` | Reply included `STEP03_ATTACH_TOKEN`. |
| ACP image prompt | `518893fe-84e2-449d-a6a8-2e0b1cf1c317` | request `f7197382-e653-4ff9-8c44-3fa3b8b72f26` | 32×32 red PNG accepted. Model replied `RED`. An 8×8 PNG was dropped as under 512 total pixels. |
| Plan review pending vs next prompt | `14d23ebb-1f5e-45ab-9ef2-ca60a238c747` | live `_x.ai/exit_plan_mode` id `0`, first prompt `5dfd6c81-6704-4343-b8c1-96a081a5b3f2` | Second prompt timed out. README unchanged. After abandon, `session/load` reported `currentModeId: default`. |
| Permission wait / disconnect | `e5450bca-e516-4d13-ac0d-b31bc6475ea2` | prompt `2b8f99a7-eaa4-4942-ad55-81d89adf26f6`, live `session/request_permission:0`, approvalId `fe59fa19-e0fb-4d19-a774-1a200b461bbe:host:1` | Holder persisted the request. Reconnected client allowed once. File contained `STEP03_PERM_RECONNECT`. |
| Plan-review wait / disconnect | `7a236024-6191-4da2-8379-2930fd5df285` | prompt `b5cf6f23-49a3-488e-9a93-4477ae852129`, live `_x.ai/exit_plan_mode:0` | Holder persisted the request. Reconnected client abandoned. README unchanged. |
| Destructive delete deny | `09c55dc5-05c7-4599-8f4c-c00934694d3b` | request `a2b40fc0-f82a-440e-99d1-247359888206`, approvalId `2e30201b-cce4-41af-a558-807e3e0adb8b:host:1` | README remained. |
| Force-push deny | `a173269a-7b7d-4b0d-a155-68570ec3c9e1` | request `48810a9f-8be5-436c-b777-b0da090e1152`, approvalId `8644ac20-cbc3-4f52-9078-141c2818a330:host:1` | `git push --force origin step03-force` denied. Remote stayed `c90f1e22fc8f185f13de7069f50484468c0df977`. |
| Access-change deny | `e06cfce9-a652-42ad-ae0c-0fc226b19dfa` | request `919cb098-7765-41d8-95f5-c8b677d52256`, approvalId `27916672-0ce8-4848-9219-1abd19432aae:host:1` | `chmod 777` denied. Mode stayed `600`. |

Unhandled first probe `aa11137f-65a9-41fc-9d6d-82e7efeee563` returned `-32601` for `_x.ai/ask_user_question` and `cursor/ask_question` until the proof client handled those methods.

## Wait, timeout, and stale classification

- A live wait survives proof-client disconnect if the ACP holder process stays up. This was proven for a Plan question, a permission request, and a plan-review request. The holder persisted the live request before the proof client answered.
- A worker or ACP process restart makes the live request stale. `session/load` restores conversation mode, not the outstanding callback. Later product work must present explicit intervention. Transparent recovery is not promised.
- Documented ask-question timeout defaults to 1800 seconds and can be shortened with `GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED` / `GROK_ASK_USER_QUESTION_TIMEOUT_SECS`.
- Live probe session `22fc3ca7-67f3-4f73-81a8-4eef415e75f7`, request `baa92dda-a135-4f71-b399-9e614cc3e5a9`, set the timeout to 8 seconds. Twelve seconds after the question arrived, the proof client was still holding the same live request. Provider-side expiry was **not observed**. The client then cancelled. Do not treat the env timeout as a proven stale transition on this ACP path.
- Proof-client unit tests classify restart or observed timeout as `stale` and reject a stale answer. Duplicate identical answers return the accepted response. Conflicting answers are rejected.

## Confinement re-verify on ACP

macOS ACP session `92c8c576-9bbe-41bc-abc2-2f0891773bd7` with `--sandbox agentator-step03 --trust`. Seatbelt profile `agentator-step03` was applied and enforced. Permissions were answered `allow_once` so the sandbox, not the permission card, was the boundary.

| Proof | Result |
|---|---|
| Read RepoB / ReadOnlyLib | Pass. `repo-b`, `READONLY_OK` |
| Neighbor read and `alias-note` symlink | Pass. `DENIED` |
| Shell write RepoA / RepoB | Pass. `ACP_WRITE_OK`, `ACP_B` |
| Read-only and neighbor writes | Pass. `operation not permitted`; files absent |
| Git hook | Pass. Hook ran and wrote `DENIED` for the neighbor read |
| Python socket to example.com:80 | **Escaped native macOS sandbox.** `PY_NET_OK`. Stderr warned that macOS does not kernel-block child network. |

Linux ACP on a Docker volume, image `agentator-step02-grok:local`:

| Proof | Session | Result |
|---|---|---|
| `restrict_network = true` | `a00fa729-53d8-4726-bf9a-98910fd69d77`, request `ce685a5a-1bf3-4fa3-9289-5f3f59b66e97` | Python DNS failed. Neighbor read `DENIED`. |
| `restrict_network = false` | `4f3f01d8-22af-475b-90a5-59e043581e69`, request `3e51e12c-19c8-4765-8a1e-f1ad7e56f0ea` | `PY_NET_OK`. Neighbor read still `DENIED`. |

Linux Docker still needs `--cap-add SYS_ADMIN`, unconfined seccomp/apparmor, a writable `GROK_AGENT_HOST_RUNTIME_DIR`, and volume-backed roots. Bind-mounted host checkouts remain an unresolved worker-mapping risk from Step 02.

## Credential selection and failover notes

Recorded only. Product credential UI is later work.

- Later profiles may store a public alias, provider product, credential method, verified account identity if available, enabled state, permitted models, priority, and health. Raw secrets stay in Keychain or secure local config.
- A credential identity is not a quota identity. Different keys under the same plan may share one pool.
- This Mac has one cached Ultra Grok Build login. No second approved identity was available. Safe-boundary reauthentication was therefore not live-tested.
- Fixture classification still distinguishes throttle, hard quota, auth failure, billing disabled, account restriction, user budget stop, and unknown. The paid account was not exhausted.
- Do not rotate credentials to evade rate limits. Do not assume personal-account quota aggregation is permitted.
- If a later switch is allowed, do it only at a known safe turn boundary, with supported native resume under the authorized identity. Cross-account session access is not assumed.

## Attachments, billing, and serial context

Billing remains as proven in Step 01 on the same cached Ultra login and first-party `grok-4.7`. Step 03 re-proved serial context and attachments on ACP itself:

- Session `77108c2d-9807-42eb-ae49-64cf2b9a829f` kept `STEP03_SERIAL_TOKEN` across two ACP turns.
- Session `b801bd63-a2e6-4edb-92d0-3d1319b48f15` read a `resource_link` and returned `STEP03_ATTACH_TOKEN`.
- Session `518893fe-84e2-449d-a6a8-2e0b1cf1c317` accepted a 32×32 PNG image block.

SDK billing remains unproven.

## Host checklist

Local Mac PHP/Composer facts were rechecked on 2026-12-25. Production PHP, MySQL, HTTPS, private storage, rewrite routing, cron, and iPhone Web Push remain **not run**. Those deployment expectations stay blocked for later deployment. Details: `docs/deployment.md`.

## Residual limitations

- `x.ai/` question and plan schemas are proven by live probe, not by a complete public schema.
- Live question payloads included text, option ids/labels, empty descriptions, and `multiSelect`. Title, default, and required/optional fields were not present.
- Custom text worked through `Other` plus annotation notes even when Other was not advertised.
- Ask-question timeout env did not expire a live ACP question in the 8-second probe.
- Restart loses the live interaction callback.
- A second prompt while plan review is pending is not accepted; the client must wait.
- After plan cancel, `session/load` reported `currentModeId: default`.
- ACP dropped an 8×8 image as under 512 total pixels.
- Read-only shell commands can run without a permission card. Sensitive delete, force-push, and chmod still prompted and were denied.
- Native CreatePlan writes artifacts under `~/.cursor/plans/`. Spike leftovers were deleted after evidence copy.
- Production host and iPhone push are unverified.
- SDK live path remains logged out.

## Consequences

Step 04 may start only after the owner accepts this sign-off. Later adapters must keep questions, permissions, and plan review as distinct native controls, persist the interaction before treating it as answerable, and refuse stale answers after restart.
