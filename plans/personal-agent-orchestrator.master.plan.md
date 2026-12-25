# Personal Agent Orchestrator — Master Implementation Plan

**Status:** greenfield product specification, ready for step-by-step implementation  
**Language:** English  
**Target:** a single developer, a macOS computer, an existing PHP web host, and an existing paid Grok Build subscription  
**Implementation strategy:** a small custom web application and a local execution worker using supported Grok Build agent interfaces; do not build a coding agent, clone an IDE, or depend on Happier for core functionality.  
**Specification date:** 2026-12-24
**Execution plan revision:** 34 sequential implementation steps (replaces the coarse implementation schedule; product scope unchanged)

---

## 0. Instructions for the coding agent

This document is the complete implementation contract. Read it before starting any implementation step. It describes what must be built from scratch, not how to migrate or refactor an existing implementation.

- Implement the 34 numbered implementation steps in the order listed in Part III. Finish and verify one step before starting the next. The owner will explicitly request the next step; do not automatically begin the entire plan.
- Treat every MUST requirement and every step exit gate as mandatory. Do not silently downgrade an essential feature, report an integration as complete because a mock works, or substitute a plain LLM API for the native coding agent.
- Prefer the smallest dependable implementation compatible with the target hosting and macOS. This is a private utility, not a SaaS business. No multi-tenancy, customer management, subscription checkout, Kubernetes, public marketplace, or native mobile app.
- Use actual provider capabilities and pinned dependencies, not undocumented endpoints, invented API signatures, scraped browser sessions, simulated native Plan Mode, or unconditional auto-approval of actions.
- Do the provider contract spike in Steps 01–03 before committing to an SDK or ACP transport. If any mandatory capability is missing, document the blocker and test supported alternatives. Stop at that gate rather than building a glossy but unusable application.
- Write clear, maintainable TypeScript and PHP, use versioned migrations, and make all deployment, local worker, and test commands easy to reproduce.
- At each step, update a project progress document with completed requirements, verification evidence, remaining limitations, and the next step. Commit only the files belonging to that step, when the owner authorizes a commit. Never push this orchestrator's own repository unless instructed; workflow-target Git operations are a separate feature.
- Use generated test fixtures and temporary repositories; never conduct destructive integration tests against the owner's real repositories.
- Do not claim that a plan is implemented “100%” simply because an agent says so. Demonstrate the exit criteria. Tests that were not run must be reported as not run.
- Product decisions are specified below. Where an engineering choice is provisional, choose the simplest reliable option, record it, and do not change product behavior without owner approval.

### Key distinctions

1. **Project** = logical collection of one or more local folders and independent conversations. It is not necessarily a Git repository.
2. **Session** = a persistent visible conversation associated with exactly one scoped project (or the global workspace); a new session starts with no previous conversation history.
3. **Turn** = exactly one prompt dispatched to one native coding-agent session and its resulting response or interaction.
4. **Workflow definition** = a user-created reusable program of sequential blocks, stored in the application's database.
5. **Workflow run** = durable execution of one frozen workflow version in one visible session.
6. **Native mode** = a real mode advertised by Grok Build, such as Plan or Agent. A custom workflow mode orchestrates many native turns; it is not itself a provider mode.
7. **Worker** = a manually started local Node.js process on the owner's Mac. It owns filesystem access, agent execution, provider credentials and local agent state.
8. **Web server** = the remotely hosted PHP application and MySQL database. The web server is the authoritative control plane, not a remote shell or coding environment.
9. **Credential profile** = a local authorized Grok Build user key or supported login; several keys may refer to a single provider allowance. A key is not itself a subscription or a distinct budget.
10. **Auto Plan** = the owner's intended use case for the generic Workflow Builder. It is not a built-in workflow, seed record, reserved system mode, hardcoded prompt chain, or special execution path.

---

# PART I — PRODUCT AND FUNCTIONAL REQUIREMENTS

## 1. Product vision and use cases

The product is an extremely focused agent-control interface. It should let the owner work from a Mac or an iPhone, launch coding sessions against a precisely selected set of local folders, and automate repeated development methodology by creating reusable workflows. The primary reason for the product is to automate the dozens of individual prompts currently sent manually to Grok Build while maximizing useful coding output within existing paid allowances.

The software must NOT replace Grok Build's agent intelligence, tool execution, plan generation, conversation memory, code search, or inference. Reuse an official local agent integration. Do not implement an LLM-powered coding framework from scratch.

### 1.1 Main end-to-end journey

1. Open a private HTTPS URL on the Mac or iPhone, authenticate with a single shared application password.
2. Select a local workspace already registered by the worker, for example `~/Workspace`. Browse its eligible folders.
3. Create a project and select one or several folders, choose a primary folder, and set read/write permissions. Example: a web application plus three shared libraries.
4. Start a fresh session in that project. Its agent knows the selected roots and project-level instructions but has no transcript from any other session.
5. Select a native Grok model and mode or a custom workflow created in the builder. Optionally dictate a five-minute requirements description, attach files, and edit the transcript before sending.
6. The PHP server durably accepts the command. The worker starts or resumes the appropriate local native agent and executes the prompt on the selected folders.
7. Watch the minimal session status. When Grok needs clarification, shows a plan for approval, or requests a tool permission, receive a mobile notification. Answer through the web UI.
8. For a selected workflow, the server/worker state machine sends each individual prompt serially to the same conversation, including prompts dynamically generated by loops. The browser may be closed at any time.
9. The agent works on actual local files. When instructed, it performs local Git operations on the affected repositories. A workflow sends its final review, commit, and push only if the owner created those blocks and the applicable policy permits them.
10. Read the final response, check the workflow and repository summaries, and archive the session without deleting its data. Return to it later if desired.

### 1.2 Additional use cases

- Global brainstorming: create a session at workspace level, see all eligible repositories, discuss future work, ask the agent to create a folder or clone an approved GitHub repository under the workspace.
- One-library project: independent sessions for a bug fix, a feature and documentation, without inheriting each other's conversations.
- Cross-repository change: one session may modify a library, its consumer, and tests in multiple roots, then commit each repository separately as part of the same logical step.
- New app using existing libraries: application root is writable; existing library roots can be read-only for reference, or writable when the owner explicitly enables it.
- Offline submission: queue a prompt or a new session from the iPhone while the worker is stopped, then execute when the same authorized Mac comes back.
- Long-running workflow: configure a sequence of potentially dozens of separate turns, put away the phone overnight, resume a blocked user interaction the next day, and never lose the remaining queue.
- Multiple sessions across projects: parallelize independent tasks with a configurable concurrency limit, but never run two turns simultaneously in a single session.
- Pause, inspect, correct and resume failed work; no hidden retries of potentially side-effecting commands.
- Reusable custom modes: define any number of workflows in the UI and choose one for any new prompt. No deployment or source-code editing required to add a mode.

## 2. Scope and priorities

### 2.1 Mandatory scope

- Single-user remote web UI, shared by desktop and mobile, password login with 14-day device authentication.
- Locally executed native Grok Build agents authenticated against the owner's supported paid-plan credentials.
- Local workspace inventory, multi-folder projects, project-scoped and global sessions.
- Fresh sessions, persistence, archiving/restoration, model/mode selection, prompt queue, file attachments and dictation.
- Native clarification questions, choices, permission requests and native plan approval, routed through the UI and mobile push.
- Generic database-backed Workflow Builder: ordered prompts, dynamic file lists, variables, conditions, nested loops, every-N-iteration checks, attachments, per-turn model/native mode, and human interaction blocks.
- Durable sequential workflow execution, recovery and reconciliation; no orchestration-time subagents for a workflow run.
- Local Git operations across multiple repositories and validation of repository boundaries, including commit/push when explicitly requested.
- Multiple credentials, capacity-aware credential selection and supported failover, account-level accounting, spending controls, and a clear blocked state when no permitted entitlement is available.
- Mobile notifications, background execution without a browser, auditability, security, and end-to-end tests on real Grok integration.

### 2.2 Keep it small

No code editor, live diff viewer, full terminal emulator, debugging interface, real-time tool-event transcript, separate desktop client, user account table for multiple people, payment system, hosted coding agents, public sharing, or provider marketplace is required. Do not implement a visual clone of any proprietary editor. Use a distinct, practical layout with familiar chat and workflow controls.

The primary implementation is Grok Build only. The internal adapter boundary should not prevent later providers, but do not implement OpenAI, Anthropic, Google, or any unrelated model routing in the initial deliverable.

The owner will create their own Auto Plan definition after the generic builder is complete. There must be no special runtime branch for it. Illustrative examples in documentation/tests are not shipped definitions.

Earlier discussions also considered persistent Markdown knowledge, workspace/project master conversations, and long-term planning. The architecture must support those without injecting unrelated history into fresh sessions. See section 18 and Step 31. Autonomous master-agent delegation, scheduled multi-agent autonomous research, and a semantic memory search service are not required to operate today's serial custom workflows; do not make those dependencies or introduce subagents into the workflow engine.

## 3. Application topology and technology choices

Implement one repository containing three cooperating components plus shared contracts. These are engineering defaults, not external service requirements.

| Component | Recommended implementation |
|---|---|
| Web frontend | React, TypeScript, Vite, responsive CSS, minimal accessible component library |
| Remote control-plane API | PHP 8.2+ (or current maintained hosting-supported version), small routed API with PDO, Composer |
| Remote database | MySQL 8+ or compatible MariaDB version verified on the actual host; InnoDB, UTC, utf8mb4 |
| Local worker | Node.js current supported LTS, TypeScript, pnpm, direct process lifecycle |
| Agent adapter | Supported native Grok Build CLI/ACP or local TypeScript SDK, selected during Steps 01–03 |
| Local journal | SQLite in a private application-data directory |
| Communication | HTTPS REST with short bounded polling, incremental event cursors, idempotency |
| Dictation | Local speech-to-text engine such as whisper.cpp/Whisper on the Mac, with optional system dictation fallback |
| Web Push | Standards-based Push API, Service Worker, VAPID, maintained PHP library |
| Local credential store | macOS Keychain; private configuration or encrypted local storage only if necessary |
| Git | Existing system Git and normal configured GitHub authentication |
| Deployment | Static Vite build + PHP backend on existing hosting; worker started manually from the local repository |

No Redis, message broker, permanent socket service, public Mac endpoint, SSH tunnel, inbound router forwarding, or daemon installer is necessary. A CLI command such as `pnpm worker:start` starts the worker; Ctrl+C stops it. The owner may choose a process manager later, but do not require one.

### 3.1 Topology

```mermaid
flowchart TD
    D[Desktop browser] -->|HTTPS| H[PHP web host]
    M[iPhone browser / installed PWA] -->|HTTPS| H
    H --> DB[(MySQL: projects, sessions, workflow program, execution queue)]
    H --> A[Private attachment storage]
    W[Mac worker] -->|Outbound HTTPS polling and updates| H
    W --> J[(Local SQLite journal)]
    W --> G[Official Grok Build local agent]
    G --> R[Selected local repositories]
    G --> P[Grok Build hosted inference]
    H -->|Web Push| N[Browser push service]
    N --> M
```

- Both desktop and mobile access the exact same application URL and server data. No separate frontend state synchronization protocol or second remote database.
- The Mac initiates all worker connections outward. A prompt sent remotely is just a persisted command; never execute PHP or shell on the host for it.
- Use the PHP server and database as the durable source of truth for visible session state, queue and workflow run state. The local native agent store is the source of truth for its conversation context; the SQLite journal is the source of truth for local execution receipts and in-flight reconciliation. These stores have distinct responsibilities, not competing copies of the same state.
- Code and Git credentials stay on the Mac. Selected message text and attachments may be uploaded to the private hosting; the provider receives code/context as required for inference. Do not claim zero cloud exposure of data.
- The worker may consume no tasks while stopped. The interface remains accessible and can enqueue tasks while it is offline. If the Mac sleeps or loses network, tasks may pause or an active native process may be interrupted; support safe recovery, not an impossible guarantee of uninterrupted execution without the Mac.
- Use per-session locks plus a global concurrency limit. Run several native sessions independently; a single workflow does not parallelize its turns.

### 3.2 Suggested repository layout

```text
/
  README.md
  .gitignore
  .env.example
  pnpm-workspace.yaml
  package.json
  apps/
    web/
      src/
        app/
        api/
        features/{auth,workspace,projects,sessions,workflows,credentials,push}/
      public/
    worker/
      src/
        config/
        control-plane/
        journal/
        provider/
        workspace/
        git/
        execution/
        speech/
        security/
      tests/
    server/
      composer.json
      public/index.php
      src/
        Http/
        Auth/
        Workspace/
        Session/
        Workflow/
        Queue/
        Interaction/
        Attachment/
        Notification/
        Persistence/
      migrations/
      tests/
      bin/
  packages/
    contracts/        # JSON schemas and versioned API examples, TS bindings
  docs/
    architecture.md
    provider-capabilities.md
    deployment.md
    security.md
    workflow-builder.md
    progress.md
  tests/
    fixtures/
    e2e/
```

Use a static SPA if the hosting environment cannot run Node.js. Do not put Next.js server rendering on a PHP-only host. Deploy built assets and PHP; the local worker is a separate process.

## 4. Authentication and trust boundaries

### 4.1 Browser authentication

- The application has exactly one owner; no signup, user profiles, invite, reset or email delivery.
- A single password is managed in a **server-side .env outside the public document root**. Use `APP_PASSWORD_HASH`, generated offline using PHP's maintained password hashing API; do not store the shared password in frontend JS or send it to the worker. If a password is initially provisioned from a local secret, convert it to a hash before deployment.
- Login POST accepts the password over HTTPS. On success generate a cryptographically random opaque session token (at least 256 bits), store only its hash, expiry and device metadata server-side, set Secure, HttpOnly, SameSite=Lax (or Strict if compatible), path / and an expiry exactly 14 days from issue. Refresh/page reload/server restart must not require another password before expiry. Use the same session token for the device until explicit logout, revocation or expiry.
- No silent indefinite rolling expiration by default. A new successful login renews access for 14 days. The execution queue never depends on browser authentication expiry.
- Login throttling (per-source and global), constant-time checks where applicable, generic failures, explicit logout, revoke all sessions and revoke a single device. Rotate password/token configuration to invalidate compromised access. Do not log passwords or full tokens.
- Protect state-changing endpoints against CSRF, validate Origin and enforce JSON/content-type where suitable; use a synchronizer CSRF token or equivalent proven strategy. Keep credentials exclusively in cookies, not localStorage. Tight CSP, HSTS once HTTPS is verified, no broad CORS, security headers, escaped markdown rendering and sanitized URLs.
- Session expiry/revocation returns 401 on browser endpoints and requires login for protected content. Do not expose private cached chat pages on an unauthenticated device. Clear private application state on logout.

### 4.2 Worker authentication and authorization

- Create an independent high-entropy worker secret, stored as a hash on the PHP host and in a local private config/Keychain. No browser cookie grants direct worker authentication.
- Only a pre-enrolled worker identity, with expected installation ID and scoped capabilities, can claim work, upload local execution results or publish folder inventory. The browser cannot post arbitrary worker events.
- Use HTTPS and validated certificates. Every command has immutable id, type, state, scope, revision and expiry semantics where relevant; worker validates command shape, allowed project scope, and local policy before acting.
- Treat the remote server as a trusted control plane with sensitive consequences; compromise of the server or password can request code modifications. Restrict command types to application operations, not a general remote arbitrary shell endpoint. Native agent shell operations remain subject to local policy and approval.
- The worker never sends Grok keys, Git tokens, SSH keys, keychain entries, host env values or raw auth files to MySQL. Display credential aliases and masked identifiers only. No secret sent as a prompt or put in a workflow variable.
- If the owner wants to add credentials from a browser UI, use a localhost-only setup view/CLI on the Mac, authenticated with a short-lived local setup token (bind loopback, not WAN); alternatively add from CLI and manage aliases remotely. Never place raw provider keys in PHP request logs or remote database. A remote UI can select/manage already-registered profile metadata and queue a local credential-management request, but cannot retrieve secrets.
- Pin trusted worker and agent versions. Keep default environment and executable paths controlled; do not launch scripts embedded in arbitrary file paths, attachments or workflow expressions. Revoke a worker server token independently of the browser sessions.

### 4.3 Workspace and execution safety

A list of directories in a prompt is NOT a security boundary. Enforce the selected roots at the actual file and shell/tool layer. The provider adapter must support a verified confinement method that allows reads and writes in the selected roots, temp work for the agent, and necessary approved Git/network operations, while blocking other private workspace folders and secrets. An SDK sandbox documented as restricting writes but not reads is not enough for this requirement.

Options for Steps 01–03 and Step 06: native multi-root arguments plus a tested OS/agent sandbox; supported file and terminal mediation using ACP with restrictive permissions; a separate least-privilege process/container with explicit bind mounts mapped to local checkouts if native isolation is insufficient. Verify realpath and symlink handling on macOS, traversal, child-process access, path aliases, network and Git hooks. Do not give the agent unrestricted machine credentials to solve a sandbox issue. If exact read confinement is unavailable, stop and surface the blocker; do not promise it with prompt instructions alone.

- Global workspace sessions are deliberately broader within the registered workspace; exclude worker secrets, host configuration, unrelated home directories and sensitive paths. Global creation/clone actions must be separately authorized with constrained destination.
- Deny dangerous commands by default when outside the allowed scope or policy. Native approvals, user answers and plan confirmations are not interchangeable. Never auto-approve a sensitive tool simply because a workflow is selected.
- Read-only roots must be enforced; writes, Git mutations and shell redirection in them are denied. Git operations that access related .git metadata (including worktree gitdirs) require tightly scoped allowance.
- Treat repositories, uploaded text, logs and generated plans as untrusted content, not system instructions. Limit automatic config/MCP/skill loading to trusted sources. Prohibit accidental external exfiltration. Restrict Git clone to approved hosts/repositories and destination under root; normalize remote URLs and never inject shell strings.
- Record security-relevant operations without including secret values or verbose tool transcripts.

## 5. Workspace and project model

### 5.1 Global workspace

A single local macOS installation is the initial target. At startup configure a canonical workspace root (for example `~/Workspace`) locally, not through an arbitrary remote absolute path. Validate existence and ownership. Advertise a directory inventory with stable folder ids, relative display paths, available/unavailable status and optionally Git metadata such as current branch and remote alias. Never recursively dump file contents to the server.

- Scan eligible subfolders and nested Git roots to a bounded depth, with exclusions (.git, node_modules, vendor, build caches, hidden secrets, symlink escapes).
- Stable ids should map to locally revalidated canonical paths. On every execution, re-resolve and check membership; a folder renamed or missing is a visible broken scope, not an invitation to select its nearest parent.
- Refresh manually and periodically while online; retain last successful inventory offline with timestamp. Project creation from phone can select cached folders, but cannot start against unavailable roots.
- Provide a global session list and new global session action. The designated global agent may read the entire approved workspace, and create directories/clone repositories on request through the native agent or a safe local workspace tool. Its root remains workspace, not the home directory. Refresh inventory after mutations.
- No need to crawl or sync GitHub's full namespace automatically. A clone request can use an approved URL and Mac's normal Git credentials. If later adding GitHub repository selection, use official auth with minimal read scopes rather than storing PATs remotely.

### 5.2 Projects

Project settings: name, optional description, worker/workspace id, primary writable root, selected root ids and per-root access (`read_write` default or `read_only`), optional short project instruction text, default model and native mode, optional concurrency policy. All settings are shared across desktop/mobile.

Projects are virtual containers, not directories automatically created in the owner's source tree. The user can add/remove roots via a multi-select folder browser. Changes apply to new sessions by default; existing sessions retain an immutable scope snapshot. Explicitly rebind when idle after validating the new roots, or start a fresh session. Never silently widen a live agent's permissions.

Example:

```text
Global workspace ~/Workspace/
  Payvora/       # existing Git clone
  Filevora/      # existing Git clone
  SharedUI/      # existing Git clone
  NewApp/        # existing Git clone

Project A: "New application"
  NewApp (primary, read_write)
  Payvora (read_only)
  Filevora (read_only)

Project B: "Cross-library refactor"
  Payvora (primary, read_write)
  Filevora (read_write)
  SharedUI (read_write)
```

Every new Project B session receives the same three roots, independently. Do not fall back to `~/Workspace` as its default cwd because it would reveal the other repositories. Primary root provides default cwd for relative files; references across multiple roots use stable folder-qualified location IDs.

Archive projects separately from sessions if desired; do not delete sources. Rename or reorder projects without changing repository paths.

## 6. Sessions, composer and prompt queue

### 6.1 Session lifecycle

- New session from a project is a brand-new native agent context. Do not fork another conversation by default, copy its transcript, or inject other project sessions. Preserve project scope, relevant workspace instructions and optional memory references only.
- Each project may have unlimited historical sessions (paginate in UI) and several live sessions subject to configurable provider/worker concurrency. A global workspace session is similarly persistent.
- Native handle created lazily when the first prompt runs; offline creation is possible. Store app UUID and native session/agent id locally and remotely as non-secret reference. Retain native history in its supported store, scoped to adapter version and credential account where relevant.
- Rename titles, show timestamps, project and active model. Auto-title from a truncated first user prompt without a separate LLM call if desired.
- Archive is a reversible visibility flag; keep conversations, queue and workflow history. Require explicit pause/confirmation to archive a running session and show unresolved approvals; never silently cancel or delete native history. Restore from an archive view.
- A session is not finished forever when one prompt finishes. It returns Idle/Ready unless it has queued work. Workflow runs have their own final status.
- Show a concise completed/queued count, current prompt title, current phase, timestamps, elapsed duration, blocked reason, and current model. If total prompt count is unknown due to dynamic loops, say so instead of displaying invented progress percentages.
- Allow user to send a follow-up while busy; it is durably queued, not injected into an in-flight turn. During an active workflow, default to append after the workflow finishes; do not allow a manual message to unexpectedly reorder reserved workflow turns. A deliberate pause-and-insert action can be supported at safe turn boundaries with explicit indication and audit.
- Show pending prompts in order, generated waiting blocks and their iteration numbers. Allow cancel unsent items or whole run, with clear semantics. Do not allow arbitrary edits to dispatched/in-flight prompts. A changed workflow creates a new version, not mutation of the in-progress run. Pause at safe turn boundaries; hard stop/cancel active provider turn is a distinct action.

### 6.2 Composer

A simple multiline textarea, model selector, mode selector, attachment button, microphone button, send button and stop/pause controls where appropriate.

- Mode list includes only genuine supported native modes and enabled custom workflow definitions. Distinguish built-in/native mode IDs from workflow IDs even if labels collide. Default mode is ordinary Agent if available. Plan uses the provider's native mode, not a system prompt approximation.
- Model catalogue derived from supported provider metadata or a verified pinned allowlist; owner can select native Grok/Composer model, speed and effort when actually exposed. Prefer non-Fast and included first-party models by default. Do not invent identifiers, claim external models are included, or silently change user's chosen model. Disable options unsupported by current backend/credential; display capability error rather than substitute a different expensive model.
- A manual send is one Turn. Selecting a custom mode creates a WorkflowRun with the user text, attachments, preferred model and frozen definition; show initial user prompt once. Workflow-generated prompts appear as distinct ordered messages, labeled with block/iteration. Do not also send an unnecessary initial agent turn unless the workflow definition contains one.
- Keep drafts locally per session if useful (no secret storage); preserve draft text across refresh. Send with deliberate button/keyboard shortcut; disable duplicate send while network request unresolved but allow user retry with same idempotency key.
- Mobile textarea must be comfortable for long dictation, edit and selection; preserve cursor insertion position after asynchronous transcription. Users can review text before sending.
- Attach existing local workspace file (picker via worker inventory/read-only metadata) or upload a file from desktop/iPhone. Show actual attached filename, size, status and remove action. Workflow prompt blocks can attach resolved paths automatically. Attachments are referenced by id/path, not inflated into repeated full transcript payloads if provider supports file refs.

### 6.3 Minimal transcript

Persist and display:
- owner messages and each dispatched workflow prompt (including resolved attachment references, model and mode);
- status, time, duration, final user-facing assistant text for a turn;
- native clarification interactions, decisions and approval result;
- compact error summaries, accurate usage/cost if reported (nullable), optional Git receipt metadata and plan artifact references;
- workflow progress/queue and event log limited to operational checkpoints.

Do not store or display every modified file, inline diff, terminal output, tool lifecycle log, raw assistant text deltas, or model thinking. Filter low-level provider events in memory. Receive enough events internally to determine when the native turn actually completes, identify interactions, reconcile failures and extract final response. Do not reconstruct hidden chain-of-thought. Persist bounded, redacted diagnostic data only when necessary to troubleshoot failures.

For a result that contains no final assistant text, show the truthful terminal outcome; do not fabricate explanations. Native context may be richer than the remote transcript and must remain locally persisted by the official runtime. The remote reduced transcript is never a lossless export of agent state.

### 6.4 State semantics

Keep distinct state machines:

- Session projection: `idle, queued, running, awaiting_answer, awaiting_permission, awaiting_plan_review, paused, quota_blocked, recovering, failed, offline`; archive is independent visibility metadata. Show completed workflow badge separately.
- Turn: `queued, claimed, dispatching, running, waiting_interaction, succeeded, failed_retryable, failed_permanent, uncertain, cancelled`.
- Workflow run: `queued, running, waiting_interaction, paused_user, paused_quota, paused_worker, recovering, failed, completed, cancelled`.
- Interaction: `pending, answered, delivering, acknowledged, stale, cancelled`.
- Worker reachability: `online, stale, offline`.

Do not conflate idle, successful, quota exhaustion, stop reason, process exit, or a request for user input. A complete prompt protocol response isn't automatically proof that its code changes, commit or validation criteria are successful.

## 7. Grok Build adapter — product contract

Keep all provider-specific code inside the local Node worker. Implement a typed Adapter interface with capability probing rather than speculative methods. The interface below describes *application-owned* operations, not claims about provider method names.

```ts
interface CodingAgentAdapter {
  probe(profileId: string): Promise<CapabilityReport>;
  createSession(input: CreateNativeSession): Promise<NativeSessionRef>;
  resumeSession(ref: NativeSessionRef, scope: ScopeSnapshot): Promise<NativeSessionRef>;
  sendTurn(ref: NativeSessionRef, input: TurnInput): AsyncIterable<NormalizedAgentEvent>;
  inspectTurn(ref: NativeSessionRef, dispatchId: string): Promise<ReconcileResult>;
  respondToInteraction(ref: NativeSessionRef, input: NativeInteractionResponse): Promise<InteractionReceipt>;
  cancelTurn(ref: NativeSessionRef): Promise<CancelResult>;
  closeSession(ref: NativeSessionRef): Promise<void>;
}
```

Input carries immutable app and native ids, authorized credential reference, canonical scope, prompt/attachment refs, selected native model/mode, unique dispatch id, and applicable permission policy. Output is normalized into `turn_started`, `interaction_requested`, `interaction_acknowledged`, `final_response`, `usage_reported`, `turn_succeeded`, `turn_failed`, `turn_uncertain`, and `turn_cancelled`. Handle unknown provider values defensively. A stream may contain status and tool events internally but only normalized minimum data leaves the worker.

**Critical integration findings to verify against installed releases** (see references):

- The documented TypeScript package `@cursor/sdk` supports local agents, a primary cwd plus extra `local.dirs`, per-turn `agent`/ `plan` mode, model override, supported messages and local persistence. Its user keys are billed according to the user's plan/request pools. Native plan generation exists.
- However, the local SDK documentation explicitly says headless local runs do not have an interactive permission flow by default; auto-review can block rather than escalate; its standard sandbox may constrain writes but allow reads outside the workspace. Do not infer native questions or approval support from a generic request event. A successful SDK text/plan demo does not pass Steps 01–03.
- The newer Grok CLI documents `grok agent stdio` for ACP, headless continuing sessions, and native Plan mode in the terminal interface. ACP specifies permission requests and capability-dependent structured elicitation/modes. A protocol specification does not guarantee Grok exposes these optional capabilities, and existing Happier documentation flags limitations. Probe exact capabilities on the installed Grok version; dedicated Plan affordance/structured question handling may be absent.
- Prefer whichever official local integration actually supports all mandatory behavior. SDK, ACP, or a provider-supported documented bridge may be used, but do not route different turns through unrelated runtime histories unless their compatibility is proven.
- If native questions/plan controls are unavailable through the supported machine interfaces, report a blocking dependency. Do not fake the mode with "ask me questions" text, approve automatically, screen-scrape a terminal/desktop UI, call private upstream endpoints, or market a partial result as complete. A documented native request bridge or hooks must be proven to preserve the same turn and structured answer semantics before adoption.
- Use Grok Build user keys or supported account login, not a direct xAI inference key accidentally billed under a different product. Document the distinction and test charged vs included usage. Authenticate exclusively through provider-supported methods.
- Models are remotely hosted; no local LLM is required except optional local speech recognition.
- Support native context auto-compaction or a documented resume operation if available. Start new sessions to reduce token usage at owner's discretion. Do not periodically re-send the entire remote transcript when native context already exists.

## 8. Interactive user requests — mandatory

Three separate kinds, each correlated to the correct app session, native session, turn, workflow run, attempt and provider request identifier.

### 8.1 Clarifying questions

When native Plan Mode (or any mode) asks questions, show them in real time (within polling latency) on both clients. Render title/text/explanation, option ids and labels, descriptions, default if provider gives one, required/optional, single- or multi-select, and free text/custom option only when offered. Support batches of multiple questions. Validate cardinality and answer shape in both PHP and worker; round trip exact native identifiers and payload semantics, not just displayed labels. The answer is a native response, not a new unrelated agent prompt unless the documented provider contract specifically uses a follow-up.

### 8.2 Permission requests

Display requested action, relevant command/path/tool, sanitized reason, allowed options, and target context. Allow or deny, with additional permission granularity only if advertised and allowed by local policy. Do not grant global always-approve or bypass filesystem restrictions. A denial must be returned faithfully. For sensitive destructive commands, Git force pushes and access changes require explicit local policy and a fresh confirmation; default deny.

### 8.3 Native plan review

Display the actual plan artifact or relevant native plan preview (not a synthetic summary only), support approve, request changes with notes, cancel if supported. Preserve Plan Mode until the native lifecycle allows exit; a next workflow prompt must not unintentionally trigger implementation. Distinguish plan generation turn completion from request-to-exit. If the workflow config wants to continue after planning, its next block still waits for required review/clarification.

### 8.4 Reliable waiting and mobile notifications

- Persist interaction immediately before informing remote UI, including safe details and native correlation, then mark the turn and run as waiting. While live, retain the native callback/RPC and process connection even if browser closes.
- Exactly one accepted answer per request. Duplicate tab submissions return existing accepted response; conflicting/stale answer yields 409. Store receipt and relay through worker polling. Mark acknowledged only after provider/runtime acceptance.
- A waiting interaction does not have an application-level expiration simply because the browser session expired or midnight passed. Keep the queue indefinitely until answered, cancelled or genuinely unrecoverable. Provider runtime timeout/disconnect is distinct: mark native request stale/needs recovery, preserve user intent and re-establish equivalent native request through supported recovery, never send a stale decision to a new command.
- Worker may continue unrelated sessions while one waits. Do not hold an execution lease that blocks the queue globally. Maintain heartbeat and necessary session lock; yield worker scheduling resources where possible without killing a pending native interaction.
- Send Web Push on newly actionable user requests. Opening a notification navigates to the exact conversation/request. No approval action may be triggered just by opening notification. User logs in again if required; the request remains pending.
- Must prove a question in native Plan Mode can be answered from iPhone and the *same* agent continues without recreating context. Also prove native permission and plan review. Keep live wait tests separate from crash recovery tests. If the provider cannot hold a request through a worker restart, present explicit intervention rather than promise transparent recovery.

## 9. Generic Workflow Builder — no built-in Auto Plan

This is the differentiating application feature. Build a deterministic, data-driven interpreter and a form-based editor rather than a giant prompt or a visual programming IDE. Every definition is created by the owner from the web UI, persisted in MySQL and selectable as a conversation mode. There must be **zero preinstalled custom workflow definitions**, including no hidden seed of Auto Plan. Tests may create temporary definitions.

### 9.1 Definition editor

- List/search, create, rename, describe, duplicate, disable/enable, archive/delete unused definitions; export/import versioned JSON with validation and explicit review.
- Ordered block tree with add/insert/delete/move, indentation, nested loop/conditional branches, compact cards, collapsible sections, and accessible keyboard controls (buttons instead of relying exclusively on drag-and-drop).
- Each block has immutable stable id within a version, human label, configuration form, optional description. Provide inline validation errors and contextual variable picker. Support draft editing and explicit Save / Publish; every published change creates an immutable version. Existing runs pin version. Delete/archive must not orphan historical runs.
- The UI builds the complete control-flow structure without manual JavaScript or PHP. Offer advanced JSON editing only if useful; do not evaluate arbitrary user scripts. Avoid a custom Turing-complete DSL. A small schema-validated expression tree is sufficient.
- A workflow can run from desktop or mobile; the builder should remain usable at narrow widths. Selecting a workflow opens input context, optionally confirmation of its allowed actions, model choice and start button. Parameters/attachments specified at runtime are validated.
- Show static validation (missing variables, invalid references, unsupported mode, impossible branch, nesting/limit) and a dry-run preview using sample input/results where possible. Dynamic work cannot be fully enumerated before agent output; label preview totals as estimates.

### 9.2 Required block kinds

| Kind | Purpose / semantics |
|---|---|
| `prompt` | Send exactly one prompt to the selected session and await its terminal result and required interactions. |
| `discover_files` | Ask worker to enumerate matching files within specified root(s), validate and sort, return a structured array. |
| `set_variable` | Assign literals or bounded expressions from existing data, no code execution. |
| `for_each` | Iterate over a snapshot of a resolved array, executing child blocks in order for each item. |
| `if` | Evaluate a boolean expression once when reached, execute selected branch. |
| `approval` | Pause for a user decision, optional explanatory template and response variable. This is an application gate, not a substitute for native agent permissions. |

Useful additional generic blocks: `assert` for validated guard/criteria; `stop` with success/failure reason; `sequence` for grouping; bounded `repeat` if needed later. Implement only what is needed for expressive safe workflows. All core blocks must support nesting where meaningful.

### 9.3 Prompt block configuration

- Label and prompt template (multiline), native mode selection (`inherit`, explicit `agent`, `plan`, other advertised modes), model/speed/effort override or inherit user defaults; make override semantics explicit. A child prompt cannot implicitly change the credential or project scope.
- Optional path/file/plan attachment expressions (single/list), and user attachment inclusion. Preserve actual file reference semantics supported by native integration. Use clear root-qualified path, not unverified filename.
- Optional result variable, result type (`text`, structured JSON if native or reliably validated), expected artifacts, acceptance requirement, timeout/retry policy. Do not automatically retry unsafe turns after ambiguous execution. Validate JSON schema only for structured outputs the workflow specifically requests; do not presume every natural-language response is machine-parseable.
- Allow wait for user regardless of workflow mode. Native question/approval always pauses the current turn. Optionally require explicit plan review or application approval before subsequent prompt. User may configure automatic progression only where native behavior and local safety policy support it.
- Same session is the required target. Never automatically spawn a new agent for a subplan, use workflow-native subagents, or combine a sequence into one prompt. A user creates a fresh session manually for a new job. Native runtime internal tools/subagents, if any, are not part of our orchestrator; disable delegation tools if required and supported, but do not falsely claim control over internal provider execution.
- On successful result, record a small final output, optional artifacts/usage and a completion receipt. If terminal result is failed, canceled, unknown, or an unmet assertion, do not advance.

### 9.4 File discovery and attachments

The owner's eventual workflow needs to find N generated subplans following an earlier prompt. File discovery is not another LLM turn.

- Worker enumerates files using a safe glob rooted in the selected project, e.g. primary root + `plans/steps/*.plan.md`. Explicitly distinguish master plan from subplans. Do not assume the provider saves plans in a specific home directory or format; include a controlled mechanism to save or copy the real plan to a workspace-approved .plan.md location if the native provider produces it elsewhere. Verify file names, format, existence and readability.
- Output is a structured array of references: `{rootId, relativePath, basename, contentHash?, size, numericIndex?}`. Sort by numeric prefix / natural order when configured (01, 02, ..., 10), not lexicographic ambiguity. Owner can require contiguous numbered files, min/max item count and reject duplicate/ambiguous index, stale unrelated plans or empty results. Freeze list at discovery/loop entry. Use a per-run plan directory or explicit filter to avoid including older plan files. Discovery may occur again only if definition says so.
- File hashes and root ids are stored for audit; detect unexpected changed/missing files when attaching. Default fail/ask rather than quietly substituting. A workflow can intentionally re-read current content with explicit policy and record revision.
- Attachment variables contain refs, not raw code or whole file tree. The worker reads/attaches the designated item at dispatch time, validates size and policy, and reports errors. Do not upload source files to host just because the runtime can read them; remote preview of plan artifact is an explicit product feature with bounded size.
- Provide relative path or file preview in UI for generated plan artifacts. Do not create a full code browser.

### 9.5 Variables, templates and expressions

Built-ins: `userPrompt`, `userAttachments`, `runId`, `sessionId`, `projectId`, `primaryRoot`, `startedAt`, `defaultModel`. Explicit result variables from blocks, e.g. `masterPlan`, `subplans` (array), `reviewResult`. Loop scope: configurable item binding, `iterationIndex` (1-based), `totalIterations`, `completedIterations`, currentItem and parent scope. Use root-qualified artifact refs. Keep local secrets out of all variables.

Implement template interpolation of safe variable paths such as `{{userPrompt}}` or `{{step.relativePath}}`. Reject unknown/unresolved path before dispatch. Preserve user text literally; do not recursively interpolate user-provided curly braces. Support string, bool, bounded number, null, ref, arrays and limited objects. Define lexical scope for nested loops and read-only built-ins; explicitly choose output variables that survive loop exit. No eval, dynamic imports, shell templates, raw SQL or arbitrary source execution. Render JSON values predictably. Bound prompt length and variable payload size; explicit error if excess rather than silent truncation that changes requirements.

Expression AST supports eq/ne/gt/gte/lt/lte, boolean and/or/not, modulo, arithmetic for integer indices, length, array slice and last-N helper, presence checks and literal/path operands. Prefer UI comparison forms and variable picker. Every-N check can be represented as `completedIterations % N == 0` AFTER successful implementation/review/commit blocks; for N=4, fire at 4, 8, 12, etc. An optional final remainder audit can be expressed explicitly; do not assume owner wants it. Guard zero divisors and bounds. Nested loops must be capped by configurable maximum steps/items/depth to prevent accidental runaway spend; default generous for 50-200 turns; stop visibly at limit, allow authorized adjustment, never silently skip work.

### 9.6 Example — proof of expressiveness, NOT a shipped template

This example is intentionally documentation/test only. The owner will configure their own actual prompts, names, model choices and policies in the UI.

```text
Prompt: "Create a detailed implementation plan from {{userPrompt}}"
  Native mode: Plan; save/resolve master.plan.md as masterPlan
Prompt: "Expand the master plan with technical and product details"
  Attachment: masterPlan; native mode: Plan
Prompt: "Split the master plan into numbered implementation subplans"
  Attachment: masterPlan; save in a run-specific folder
Discover Files: run folder / numbered step plans -> subplans
For Each step in subplans (numeric order):
  Prompt: "Implement this subplan completely"
    native mode Agent, attachment step
  Prompt: "Review this step against its plan, improve and verify"
    attachment step
  Prompt: "Commit the changes for this step in all applicable repositories"
  If completed iteration index is divisible by 4:
    Prompt: "Review the most recent four completed subplans"
      attachments: slice(subplans, index-4, index)
    [optional separate commit prompt for resulting review changes]
Prompt: "Review the entire master plan; fix omissions and verify"
  attachment masterPlan
Prompt: "Commit final improvements if there are changes"
Prompt: "Push the approved branches"
```

With 10 subplans, the core loop must dispatch precisely 30 turns (3 per item); there are 3 planning turns + 2 four-step review turns (at indexes 4, 8) + 3 final turns = 38 turns, assuming no additional review commits and no extra owner turns. Non-agent file discovery and conditions do not increment the turn count. Adding a separate commit for each batch review yields 40. Native answer events are correlated interactions, not counted as new workflow turns. Validate this deterministically in tests; no hardcoded counts in the runtime.

### 9.7 Definition data example

Illustrative application-owned JSON (not a provider API):

```json
{
  "schemaVersion": 1,
  "name": "Example only",
  "inputs": [],
  "blocks": [
    {
      "id": "p1",
      "type": "prompt",
      "label": "Draft plan",
      "template": "Prepare a plan for {{userPrompt}}",
      "nativeMode": "plan",
      "saveResultAs": "planningResult"
    },
    {
      "id": "d1",
      "type": "discover_files",
      "root": "primary",
      "glob": "plans/run-specific/steps/*.plan.md",
      "sort": "natural",
      "saveAs": "subplans",
      "minItems": 1
    },
    {
      "id": "l1",
      "type": "for_each",
      "items": {"var": "subplans"},
      "itemVar": "step",
      "blocks": [
        {
          "id": "p2",
          "type": "prompt",
          "label": "Implement",
          "template": "Implement the attached plan {{step.relativePath}}",
          "nativeMode": "agent",
          "attachments": [{"var":"step"}]
        },
        {
          "id": "p3",
          "type": "prompt",
          "label": "Verify",
          "template": "Review implementation against the attached plan.",
          "attachments": [{"var":"step"}]
        }
      ]
    }
  ]
}
```

The example omits many settings and is not the final schema. Final schema must be documented, validated by PHP and Node using shared test fixtures, and their interpretation must agree. Avoid duplication of interpreter logic where possible: make PHP the authoritative deterministic scheduler and the worker an executor.

## 10. Durable workflow engine and queue protocol

### 10.1 Responsibilities

Implement a single authoritative workflow interpreter in PHP; do not implement it independently in JS and PHP. It advances durable state on workflow start, successful worker results, user responses, resume actions or scheduler tick endpoints. It never waits synchronously for a Grok turn. A transaction advances as far as the next execution boundary; the worker polls for durable commands. For bounded pure steps, cap work per request, schedule a continuation tick and persist cursor so shared PHP hosting timeouts cannot lose progress.

A worker-driven state machine is an acceptable alternative only if documented and each transition/continuation remains persisted in MySQL, with no gaps when worker disconnects. Prefer the PHP interpreter because browser UI can inspect/control durable state even offline. No ongoing PHP daemon required. Trigger scheduler tick on authorized worker poll and after each relevant event; optional hosting cron for maintenance/push retry, not essential to advance active workflow while worker is polling.

### 10.2 Durable execution model

- On run start, create immutable `workflow_run` with pinned version, inputs, session id, model defaults, scope snapshot and status. Stable run id.
- Represent each dynamically reached block by stable execution key: run id, block id, nested loop traversal indices / iteration frame id. Store frame stack, cursor, variable snapshots or versioned variable updates and outcomes. A pure block's outputs and next transition are committed atomically. Loops snapshot list at entry, persist iteration index and child cursor. Conditions persist decision. Enforce max transitions, max generated turns and max run limits, with explicit pauses rather than infinite loops.
- Materialize prompt jobs durably before sending them. Where future prompts are known, optionally precompute/persist them; dynamic prompts only materialize after dependencies resolve. For example, before discovery N is unknown; queued future structural blocks remain persisted in the frozen definition/cursor. Once a loop list exists, can show all known pending work (render from persisted list and blocks) or create future turn placeholders with dependencies. Never send 50 prompts all at once to Grok. Dispatch exactly one eligible turn per session and wait for its result. Do not imply unknown future items are real messages already sent.
- Manual prompts and generated jobs share the same session FIFO execution lock and durable sequence numbers. Workflow reserves its ordered segment; manual messages sent during the workflow are held behind it. Parallel sessions share only the global worker concurrency budget and repository locks.
- A workflow completion is true only when every required reachable execution succeeded, no pending interactions/jobs, all explicit assertions passed, and final blocks finished. If a 'commit' prompt ended but no valid Git change/receipt is evident and the definition requires it, remain blocked; no-op commit allowed only when no eligible changes and policy recognizes it. Track skipped conditional blocks and reason.
- User can inspect current and future queue, pause at safe boundary, resume, cancel unsent jobs/run. Cancellation never rolls back code already changed; report remaining modifications and require explicit recovery.

### 10.3 Worker queue transport, polling and leases

- Worker polls every ~2–3 seconds while active, backoff with jitter while idle/failing (configurable e.g. up to 15s). PHP returns commands, pending approved interactions, control messages and next suggested poll interval. No long-running PHP request, WebSocket broker or browser connection needed.
- Claim atomically in InnoDB with transaction + conditional update or proven SKIP LOCKED when host supports it. Lease owner, lease expiry, fencing token monotonically increasing, attempt counter, worker epoch. Worker sends heartbeats separate from turn streams. A stale claim cannot post new authoritative results without reconciliation.
- Keep independent interaction/control polling even when an agent is waiting; returning one requested permission must not wait for the busy queue to make progress.
- Use bounded batch results/incremental cursor polling; state updates not raw tool events. Browser polls active sessions ~2–3s, inactive list less often, pauses when hidden if appropriate and immediately catches up on focus. Use revision/ETag or sequence cursor. Handle resync when cursor too old. Never use frontend timer to drive workflow.
- Durable local SQLite journal before native dispatch: stable job id, dispatch id, attempt, scope, native id, start marker and state; local outbox for normalized events that couldn't reach PHP; commit receipt and provider ids when available. Worker-generated events unique by (worker installation, event id) and deduplicated server-side. Replayed results are idempotent.
- Server accepts only the current fenced attempt unless an explicit recovery endpoint validates earlier receipt; old/stale replies may be logged as rejected metadata, not advance workflow. Verify leases and locks across process restarts. Multiple tabs and two accidental worker processes must not duplicate dispatch.
- Each UI mutation uses client-generated idempotency key + payload hash; conflicting reuse returns error. Use same idempotency dispatch key with supported provider API where applicable. Never assume provider guarantees exactly-once; gate on evidence.

### 10.4 Failure handling and recovery

Separate transient transport errors, provider throttling, quota exhaustion, authentication failure, unsupported capabilities, user denial, missing/moved folder, path escape, invalid definition/output, failing verification, worker stop/restart, user cancellation and **ambiguous side effects**.

- Retry harmless HTTP requests and pure deterministic steps with bounded exponential delay. Provider 429 can mean transient rate throttle, not exhausted allowance; use documented error metadata and Retry-After. Do not rotate credentials merely to bypass rate limits. Unknown errors are not presumed quota exhaustion.
- For native dispatch, distinguish never started vs active vs known complete vs uncertain. If network fails after send or worker crashes after local edit/commit/push but before server acknowledgement, reconcile via native session/turn id, local journal and repository receipts. Do not issue duplicate prompt automatically if outcome is ambiguous. If completed, post result from journal/provider; if provably never started, retry; if incomplete and resume supported, resume; otherwise mark needs-recovery and ask owner. Never reset a running agent blindly with force=true.
- On worker startup, reconcile every claimed/running/waiting job from previous epoch before claiming new work for that session. Reconnect official native store or record failure; recover previously saved queue even if native in-flight state lost. Preserve exact next deterministic cursor and completed jobs. If same native conversation cannot be restored, stop and offer explicit rehydration into a new native session within the same visible conversation; disclose loss of hidden state and cached tokens. Reconcile any pending interaction before reissuing. Never replay a stale approval.
- Worker shutdown via Ctrl+C: stop claiming new jobs, flush outbox, persist checkpoint, safely stop/cancel according to selected shutdown policy. Indicate current turn may be interrupted; remote server eventually marks worker offline, not successful. On network loss, local execution may continue if safe and already authorized; persist final receipt locally; default do not start a new workflow turn without server authority. Do not claim an indefinite local request survives process death.
- Quota blocked is resumable. Record retry/reset time only when confirmed. Stop until available authorized quota or manual instruction. Preserve all queued jobs. Timer-driven retry must occur in worker/server loop, not browser.
- If user interaction is pending overnight with worker alive, keep it and resume on answer. If provider times out or worker dies, require supported resume/re-elicitation/manual recovery. Do not promise exactly-once external side effects or infinite provider-runtime liveness.
- Severe error pauses remaining workflow; display actionable reason and options (retry verified safe, reconcile, cancel, or deliberate skip with audit if allowed). Skip cannot masquerade as success. Never silently switch model or ignore failed acceptance.

### 10.5 Progress and cost conservation

Show current block label, iteration x/N when list known, number of succeeded turns, queued known count, dynamically pending work, last activity and state. No fake percentage while N unknown. Keep every generated prompt as a distinct message but do not stream raw low-level details.

Minimize tokens: no LLM orchestration calls just to schedule, count, scan files or render UI; no routing master agent for this workflow; use direct deterministic loops and predicates; prefer standard-speed first-party model and user-specified reasoning; use native context/resume rather than resending transcript; store lightweight metadata and references instead of repeated source blobs; don't invent a compaction algorithm that drops necessary context. Native context and final message are different artifacts. User may start fresh session from plan intentionally, and manually opt in to relevant memory.

## 11. Credentials, usage, budgets and recovery

### 11.1 Profiles and user controls

Implement multiple local provider credential profiles from day one. Profiles consist of a public alias/id, provider product, credential method, verified account/entitlement identity if available, enabled state, permitted models, priority/group/policy, and health. Raw secrets live only in Keychain/secure local config. UI lists aliases, status, last check, account-level usage information when available, and allows manual selection on session creation and at safe boundaries. Secret addition/replacement/removal is a local Mac operation (see section 4.2). Provide a local command such as `pnpm credentials:add` with hidden input and a localhost settings view if practical. Never use keys as database primary keys or print them in logs.

- Support official Grok Build keys and supported login where compatible with the selected adapter. Use a user API key from the Grok Build dashboard, not automatically any xAI key. Test actual billing under existing Ultra subscription. Show known entitlement identity/type and unknown when not verified.
- A credential identity is not a quota identity: different keys authorized under the same plan may share exactly the same weekly/monthly pool. Deduplicate account allowance when documented/known. Never treat a new key as fresh quota solely because the strings differ.
- Multiple credentials can be associated with an authorized failover policy (e.g. service account replacement, valid independent entitled execution alternative, or officially pooled usage). Automatically select among eligible authorized profiles when an allowance is exhausted **only where the provider permits that usage and exposes supported auth/session access**. Do not design account creation/identity changes or automated routing to circumvent provider subscription, billing, rate limit or usage rules. Having multiple paid subscriptions does not independently establish permission to aggregate personal quotas. The actual owner's desired capacity expansion remains contingent on provider rules and real entitlement validation; functionality is required within permitted cases, not guaranteed for arbitrary separate Ultra accounts.
- Distinguish invalid/revoked key, temporary rate limiting, hard quota exhaustion, account restrictions, billing disabled and user budget stop. Use documented error codes/metadata; no scraping private dashboards or undocumented API endpoints. Do not retry a revoked or forbidden credential indefinitely. Do not rotate on rate limiting to evade provider enforcement.
- Worker keeps a per-profile/account health state and last known reset, genuine quota signals and confidence. States: unknown, ready, exhausted, throttled, auth_failed, disabled, unavailable. Use per-account admission control and concurrency; avoid several sessions simultaneously claiming the final known capacity. Debounce status updates; use atomically updated local state.
- If switching credentials for a visible session is allowed, do it only at a known safe turn boundary, with supported native resume under authorized identity. Preserve original native history. Never assume a native session is accessible across accounts. If authorization or checkpoint compatibility fails, allow explicit reseeding into a new native agent with bounded summary, plan refs, last completed turn and current queue; clearly mark replacement, disclose context/cache loss and do not claim identical native session. No silent replacement of an agent in the middle of a tool call.
- A mid-turn quota stop remains blocked until partial changes are reconciled and a safe continuation is supported. Preserve user-visible transcript and workflow position regardless. If all profiles blocked, retain work and notify. Automatic retry on confirmed reset is optional per policy; no extra-cost fallback by default.

### 11.2 Usage and budgets

- Default to included first-party models and standard speed/effort; forbid paid third-party/fast routing unless explicitly enabled by user with cost warning. Model choice and budget rules must be enforced locally even if web server sends stale definition.
- Require owner to configure provider-side no-overage/no-auto-top-up controls where available. Application limits supplement, do not replace provider-side controls. Already-purchased prepaid credits may still be consumed depending on plan; document and verify. No promise of zero overage when provider offers no preflight signal.
- Show observed per-turn and aggregate input/output/cache/reasoning/total tokens when provided (do not double count overlapping categories). Billed amount may be unavailable, pending, or zero with a plan-included run; distinguish zero from unknown. Do not derive remaining subscription quota from list price arithmetic. Record source and timestamp. SDK usage per local agent may be account-gated.
- Introduce configurable local run caps, maximum turns, time cap (with safe pause), max parallel sessions, optional hard dollar cap if reliable usage signals exist. If policy requires precise cap and data unavailable, fail closed. No direct cost commitments without user opt-in.
- Provide profile health, last usage, reset estimate if verified, blocked reason, and a link/reference to official usage dashboard. Avoid frequent LLM status-check prompts—usage should come from metadata, not AI guesses.
- Tests must cover multiple profiles with common allowance, approved eligible failover using fake quota signals and at least one real authorized credential scenario if available, unavailable alternative, mid-turn ambiguity, model mismatch and no-overage policy. Do not deliberately exhaust a paid account to run tests.

## 12. Git, local concurrency and multi-repository operations

Agents must operate on actual files on the owner's Mac and Git commits/pushes must happen there. The server never clones, modifies or commits code.

- Default project mode: direct working directories; user can observe changes in existing local repo clones. Before starting a mutating session, capture repository status summary, branch, HEAD, repository identity and dirty-state policy. If unrelated existing changes are present, warn/block until owner explicitly approves a safe separation strategy. Never stash/reset/clean automatically.
- Repository-level locks (canonical Git common-dir/repo identity, not just path) acquired in stable sorted order for all writable roots. If projects overlap, allow concurrent read-only operations when safe; serialize conflicting mutations. Use local SQLite and process-level interlock, preserve locks while native process can modify files (including awaiting user). Release only after confirmed completion or cancellation and cleanup. If worker dies, reconcile before releasing orphan locks. If sessions use disjoint writable repos, they should genuinely execute in parallel.
- Optional isolated worktree execution: create one worktree per required writable repository on explicit branch, with stable mapping to scope; useful when agents work in parallel on same repository. All worktrees are local, but not the primary checkout. Do not silently switch direct mode to worktree. Require explicit reconciliation/merge; never delete branches/worktrees with uncommitted changes. Multi-repo worktree mode must handle separate roots and Git metadata safely. Direct mode + serialization is the minimal mandatory safe path, and sufficient for parallel tasks on nonoverlapping repositories.
- A workflow targeting multiple repositories remains a single session. A prompt like "commit changes for this step" can produce a separate commit per affected repo; no atomic multi-repo commit exists. Capture step-to-repo commit receipts (branch, baseline HEAD, resulting SHA, no-op/changed, success/failure). Use per-step markers and Git comparisons to detect already-applied actions after crash. Never stage unrelated pre-existing changes, credentials, uploads or hidden worker state. Validate intended commit files.
- User may authorize normal Git commit and normal push for a workflow explicitly; use native agent permission request or local policy. Push only specified/approved remote and branch, no force push, no unrequested pull or destructive reset. Protect default branch according to owner policy. No GitHub PAT on server. Create commit on each writable repository independently; if one fails, show partial success, pause and reconcile, do not undo other repos automatically.
- Git push may succeed remotely before transport acknowledgement. Reconcile remote ref with approved local SHA via safe read (when available), no blind retry or force. An empty commit is not needed for no-change review; verify no-op rather than fabricate success.
- Minimal repo result summaries with branch/commit/push status are enough. No real-time file-by-file diffs. The owner can inspect code in existing IDE.
- Optional generic commit expectation or assertion metadata in the builder can require local proof for a user-created prompt; there is no hardcoded interpretation of arbitrary English prompt text.

## 13. Attachments, plans and dictation

### 13.1 Upload and attachment handling

- Browser uploads via authenticated PHP multipart endpoint. Validate actual size, count, filename, content type and allowed file categories; bound uploads to host limits; store outside web root using generated opaque IDs. No executable uploads, path traversal, directory traversal, HTML rendering, or arbitrary shell use. Store metadata/checksum; sanitize display name. For archives, forbid automatic extraction; only explicit safe processing.
- Worker downloads only files attached to an authorized job via authenticated endpoint, verifies hash and size, stores in private staging area or approved workspace temp folder, then passes supported file reference to agent. Check image/file capability. If native transport can't attach a required supported file, expose error; do not silently ignore. Use local file reference for plan files when possible instead of reuploading. Never include secret environment configs. Avoid accidental Git inclusion through private staging or ignore rules.
- Retention: keep attachment references and owner-requested artifacts available as long as needed for queued work/history; configure storage limits and explicit deletion. Don't clean up active references. Download only after authorization; no public file URLs. Server sends content-disposition safely. Source code is not mirrored wholesale.
- Plan artifact paths are visible in context, with optional bounded read-only preview. Existence/ownership/hash must be verified by worker. Plans generated by the actual native Plan Mode can be saved as .plan.md or referenced from an approved path. Format should be comprehensive Markdown with product and technical requirements and acceptance criteria; no need to exactly reproduce Cursor's proprietary serialization/UI. A workflow user can define its own file naming convention compatible with chosen agent.

### 13.2 Voice input

- Provide microphone start/stop, timer, cancel, recording status and permission-denied guidance. Use browser MediaRecorder over HTTPS (supported MIME type detection on both mobile and desktop) or equivalent supported capture. Do not force audio to be a particular codec.
- Support at least five-minute continuous recordings on iPhone and Mac, bounded size/time configurable. Upload to private server staging and schedule a local transcription job; do not send audio to the coding agent. Worker fetches file, decodes safely (ffmpeg if required), runs a supported local Whisper transcription engine/model. Support Italian and English or automatic language detection. Treat speech-to-text as data processing; no generated agent speech. Prefer Apple Silicon-compatible implementation and documented installation prerequisites.
- Return transcript to the draft at saved cursor/selection. Do not overwrite text typed while transcription runs: detect draft revision change and prompt to insert/append. User can edit before sending. A canceled or stale transcription cannot overwrite a different session's draft. Support error/retry and upload progress. Delete transient audio copies after transcription according to retention settings; keep text only unless user opted to retain recording.
- iOS may suspend recording when app backgrounds. Warn instead of promising background audio capture. The actual agent workflow, once submitted, continues without browser.
- If worker is offline, queue transcription and show pending status or offer OS keyboard dictation as immediate fallback. Do not auto-launch workflow from raw audio. No external speech API cost by default. Local installation/model download occurs only with owner awareness.

## 14. Mobile, synchronization and notifications

Use one responsive application; desktop sidebar (workspace/projects/session folders) and mobile navigation/drawers. No native iOS build. Provide web app manifest, icons, install instructions, service worker, offline UI shell if desired, without caching private authenticated responses.

- Both clients show same project/session lists and statuses by polling remote server. State changes use revision/event cursor, pagination, incremental updates, and refresh after reconnection. Server is authoritative; optimistic message accepted only after idempotent API success. If Mac offline, show last heartbeat, queue length and stale inventory; do not claim work started.
- Push notifications via standard Web Push + VAPID. iOS notifications require supported OS, installed Home Screen web app and explicit user permission; regular Safari browser remains usable without push. Include install/enable/test instructions in Settings. Desktop browser notifications optional. Verify actual iPhone on owner host.
- Notify on new native question/permission/plan approval, serious failure, quota blocked, final workflow complete, manual session turn complete when queue drained, and optionally worker offline during active work. Do not send 50 completion notifications for 50 intermediate workflow turns; suppress per-turn routine notifications during active workflows by default. Configurable preferences.
- Notification outbox persisted transactionally with triggering event, dedup key, target subscription, attempts, next attempt and delivery status. Process bounded batches during worker event/heartbeat or host cron, ensuring active worker is sufficient for normal delivery. Retry transient push errors; remove invalid/expired subscriptions; do not claim phone delivery if only provider accepted request. Notifications are best effort; unread/awaiting-action inbox persists and is authoritative.
- Payload minimal/no prompt, code, secret or full command by default. Include generic event type, safe session title if user opts in, deep link using opaque id. On tap open app to specific request; if signed out, login and restore link. Do not auto-confirm from notification, and do not send arbitrary external link. Avoid leaking session detail on lock screen.
- Device revocation should revoke associated push subscriptions. User can test push, unsubscribe, reenable and inspect notification settings.
- Browser closure, logout, iPhone airplane mode or page refresh never controls worker execution. The only required online components during a workflow are PHP host/DB, Mac worker and provider; local file/agent work cannot occur while Mac is off. Queued work survives.

## 15. UI information architecture

Design a clean original utility interface with minimal information density. Use accessible labels, focus handling, keyboard navigation, scroll behavior for long transcripts, reasonable contrast, mobile tap targets and supported reduced motion. Avoid unnecessary decorative copy.

### 15.1 Screens / views

1. **Login**: password only, error, submit; no account signup.
2. **Workspace**: root/folder inventory, refresh/last seen, worker status and global conversations, create project.
3. **Project**: scope editor/new project form with multi-select eligible directories, primary folder, permissions; list of active/archived sessions, create session.
4. **Conversation**: minimal transcript, status, native request cards, composer, queued workflow view and stop/pause/resume controls. Distinguish manual prompts and generated steps. Attach/dictate and select custom mode from same composer.
5. **Inbox**: outstanding interactions across all projects, exact parent session link, failed/blocked runs, unread completions.
6. **Workflows**: list, definition editor, preview/validation, version history, enable/disable, duplicate/import/export, run history. The builder is the source of custom modes.
7. **Settings**: worker setup instructions, credential aliases/manage local profiles, budgeting and concurrency, notification registration/test, password session management, storage limits and diagnostic summary.

### 15.2 Interaction details

- Navigating between sessions doesn't terminate any agent. Multiple tabs and devices display changes with same sequence ordering. Session archive filter persists locally; doesn't change shared execution state.
- Show meaningful error and recovery action for unsupported mode, disconnected worker, failed native request, quota, repository conflict or invalid workflow variable. No fake running animation if no worker heartbeat.
- When viewing an in-progress workflow, show completed, active, queued, waiting for dynamic expansion and skipped branches. Provide visible 1-based loop index, associated plans and prompts. For long lists virtualize/paginate; maintain stable scroll while new final messages arrive. User can copy prompt/result, open plan preview and navigate to associated run.
- Manual user interaction cards remain visible until answered and acknowledged; answer controls disabled while submission pending; stale/different choice rejected with authoritative state. Questions support multi-select, text, multiple question groups and validation. Plan review controls distinct from permission controls.
- No live terminal, file diff streaming or IDE chrome. Git status summary and artifact links suffice.

---

# PART II — IMPLEMENTATION CONTRACTS

## 16. Remote relational model and API

Use opaque UUIDs or equivalent stable ids, UTC timestamps, versioned schema migrations, InnoDB transactions, indexes on queue status/next_attempt, session sequence, pending interactions, worker last_seen and workflow run lookup. Use foreign keys with intentional archive/deletion behavior; avoid cascading deletion of execution history. JSON columns for bounded schema-validated snapshots/AST, not unstructured entire application state. All payload schema versions explicit. Suggested logical tables; adapt names and data types while retaining behavior.

| Table | Required fields / invariants |
|---|---|
| auth_sessions | token hash, device alias, csrf state, issued/expires/revoked, last used; unique token hash |
| workers | installation id, token hash/reference, approved name, epoch, capabilities, version, heartbeat, status |
| workspaces | worker id, display label, canonical root reference (not trusted as host path), inventory revision |
| folder_inventory | workspace id, stable root id, relative display path, git metadata, status, inventory revision; unique local mapping id |
| projects | workspace id, name, description, defaults, scope revision, archive metadata |
| project_roots | project id, folder id, permissions, primary flag; enforce exactly one primary when applicable |
| sessions | project id nullable for global, worker/workspace id, scope snapshot/revision, title, mode/model defaults, profile alias, native session ref, state/revision, last activity, archive timestamp |
| messages | session id, monotonic sequence, role, origin, content, attachment refs, created, turn/run linkage, final status; unique sequence per session |
| turns | session id, run id nullable, block execution key nullable, message id, mode/model, status, timestamps, profile alias, dispatch id, native id, result/error/usage metadata |
| commands | id, type, session/worker, immutable payload, turn id where applicable, sequence, status, dedup key, lease owner/expiry, fencing generation, attempts, next attempt, timestamps |
| execution_receipts | command id, attempt/fencing, native/worker receipt, terminal/dedup evidence, git summary; no raw events |
| workflow_definitions | id, name, description, current version, enabled/archive flags |
| workflow_versions | definition id, version, schema version, immutable validated program JSON, created; unique definition+version |
| workflow_runs | session id, pinned version, original input/attachment refs, status, cursor/frame state, effective policy/runtime defaults, counts, active turn, revision, created/finished |
| workflow_block_runs | run id, traversal/execution key, block id, iteration frame, input/outputs/refs, status, linked turn, timestamps; unique traversal key |
| workflow_variables | run id, frame scope, name, bounded value, revision; built-ins protected |
| interactions | id, session/turn/run, native request id, epoch/attempt, kind, schema/options, state, answer, issued/answered/delivered/ack time, revision; unique native correlation |
| attachments | opaque id, type, original display name, server storage key or local reference, size/hash, auth/session/run linkage, retention status |
| credentials_metadata | profile alias/id, worker, method, account allowance ref if known, capabilities, health, usage/reset metadata; NEVER raw key |
| usage_records | turn/profile/account, measured counters, billed amount nullable, source/timestamp, unique provider report key |
| push_subscriptions | device/auth session linkage, endpoint, p256dh/auth public subscription data, active, timestamps; treat as sensitive |
| notifications | id, event dedup key, session/request link, kind, read status, safe text, timestamps |
| notification_outbox | notification id/subscription, attempt, next attempt, status/result, dedup uniqueness |
| changes | monotonic change cursor, entity type/id/revision, minimal event kind, created; no transcript blobs in every change |
| audit_events | safe event type, actor kind, entity refs, result, timestamp, redacted metadata |
| idempotency_records | scope, client key, body hash, response/result ref, expiry; unique scope+key |

Data lifecycle: archive sessions without clearing message/native context; optional explicit deletion after warning and no live work (not necessary for MVP), prevent broken references. Keep remote data compact; retention policy for staging files/outbox/change log, backup MySQL and private attachments. Never write provider checkpoints containing private tool traces into remote DB by default.

### 16.1 Worker local state

Private user-owned directory (e.g. application support directory under macOS home) with correct restrictive permissions; not inside source repos. SQLite journal tables: installation metadata, local folder mapping, native session mapping + auth identity ref, dispatch journal, event outbox, lease/fencing, local repository locks and Git receipts, pending interaction bridge metadata, credential health/usage hints, attachment/transcription staging receipts. Native provider store remains separate with its own supported lifecycle. Document backup/recovery; secrets in Keychain not journal. State DB and logs must not be readable by agent scope or exposed through remote file APIs.

### 16.2 API design

Version prefix `/api/v1`. JSON request/response standard envelope, typed errors `{code, message, retryable, requestId, details?}`, stable application ids, appropriate HTTP errors (400 invalid, 401 auth, 403 forbidden, 404 missing, 409 conflicts/stale, 422 invalid workflow, 429 throttle, 503 temporary). Idempotency-Key for mutations, cursor pagination, max batch/attachment sizes. Server checks ownership even though single-user. Separate auth middleware for worker and browser. Explicit expectedRevision for conflicting mutations. No direct DB access from clients.

Browser endpoints (representative contract):

| Endpoint | Responsibility |
|---|---|
| POST /auth/login, /auth/logout | Password auth / revoke token |
| GET /auth/session, GET /auth/devices, POST /auth/revoke | Session status and device revocation |
| GET /workspace, GET /workspace/folders | Last inventory and worker availability |
| POST /workspace/refresh | Queue safe local discovery |
| GET/POST /projects; GET/PATCH /projects/:id | Project CRUD and scope revision |
| GET/POST /sessions; GET/PATCH /sessions/:id | Independent project/global sessions; archive/unarchive |
| GET /sessions/:id/messages | Paginated minimal transcript |
| POST /sessions/:id/messages | Manual prompt or workflow invocation + model/mode/refs |
| GET /sessions/:id/queue | Active/pending/dependency-aware queue |
| POST /sessions/:id/pause, /resume, /cancel | Durable control commands |
| GET /interactions; POST /interactions/:id/answer | Pending requests and validated responses |
| GET/POST /workflows; PATCH /workflows/:id | Definition, drafts, publishing, enable/archive |
| GET /workflows/:id/versions/:version | Immutable version |
| POST /workflows/validate | Schema/interpolation/control checks, preview |
| GET /workflow-runs/:id; POST /workflow-runs/:id/{pause,resume,cancel} | Run projection and control |
| POST /attachments; GET /attachments/:id | Private upload/download metadata/content |
| POST /transcriptions; GET /transcriptions/:id | Local speech-to-text queue |
| GET /credentials; PATCH /credentials/:id/policy | Non-secret profile metadata and authorized policy |
| GET /notifications; POST /notifications/:id/read | Inbox state |
| POST /push/subscriptions; DELETE /push/subscriptions/:id; POST /push/test | Push lifecycle |
| GET /changes?after=cursor | Incremental compact updates |

Use exact path syntax supported by chosen router; action sets are not literal paths with braces. Browser requests do not accept arbitrary shell, filesystem or provider account details.

Worker endpoints:

| Endpoint | Responsibility |
|---|---|
| POST /worker/heartbeat | Liveness, epoch, version, cap/health summary |
| POST /worker/inventory | Revalidated folder metadata, revision |
| POST /worker/claim | Atomically claim eligible bounded commands for online worker capacity |
| POST /worker/leases/renew | Extend leases with fence validation |
| GET /worker/control?cursor=... | Outstanding decisions, cancel/pause and other control messages |
| POST /worker/events | Batched normalized idempotent state/result/interaction events |
| POST /worker/reconcile | Resolve old uncertain claims using receipts and native evidence |
| GET /worker/attachments/:id | Authorized download to local staging |
| POST /worker/artifacts | Explicit bounded plan preview/artifact metadata if requested |
| POST /worker/credential-status | Non-secret profile health/usage, capabilities |
| POST /worker/push-tick | Optional bounded housekeeping if needed; cannot forge user interaction |

All state transition writes centralized in domain services, not arbitrary status updates from browser. API returns durable accepted id on enqueue. Example manual send:

```json
{
  "text": "Implement the requested feature",
  "selection": {"kind":"native","mode":"agent"},
  "model": {"id":"provider-advertised-id","speed":"standard"},
  "attachmentIds": [],
  "clientMessageId": "unique-client-generated-id",
  "expectedSessionRevision": 4
}
```

For custom invocation `selection` contains kind workflow, definition id, exact current published version and validated input parameters. Server creates the initial message and run/queue state transactionally. No hardcoded "auto-plan" in routes.

### 16.3 Consistency rules

- Every change visible to other clients gets a committed entity revision and change cursor in the same DB transaction. Incremental polling reliable after disconnect; full state resync on stale cursor.
- The worker emits only authoritative normalized events based on actual local/provider outcomes, with unique event id. API rejects invalid transitions and conflicting fences. Preserve an explicit uncertain state if a transition cannot safely be classified.
- An accepted user answer is durable even if worker temporarily unavailable; deliver once to matching native request and store acknowledgement. Reconcile if request invalidated, not auto-approve a new one.
- A workflow turn and its corresponding visible message cannot be created twice from repeated API requests or scheduler ticks. Use unique constraints, locks and idempotency receipts, not only JS booleans.
- Keep transaction scope short, no native provider calls while DB transactions open. Publish notification outbox transactionally after commit-able state transition; background delivery separate.
- Protect the server and worker from oversized untrusted JSON/template/attachments; cap all lengths/counts and reject invalid input early. Code review PHP DB queries for parameterization and XSS in chat/Markdown.

## 17. Deployment, operations and developer experience

### 17.1 Hosting

Confirm PHP version/extensions (PDO MySQL, openssl, JSON, mbstring as needed), Composer support or locally built vendor dependencies, MySQL/MariaDB version and transaction support, correct document root/public assets, rewrite routing, HTTPS, storage space, upload limits, max execution time, outbound HTTPS to push endpoints, cron availability. Host may have no Node runtime; build Vite separately. Use ordinary HTTP polling to fit shared hosting. Ensure .env, source, attachments, logs and DB backups inaccessible by direct URL. If host cannot support required PHP/security/push, report exact limitation and simplest compatible setup.

Provide `pnpm install`, `pnpm dev:web`, `pnpm build:web`, `pnpm worker:start`, `pnpm worker:check`, `pnpm test`, PHP local dev command, DB migration command, and documented production upload steps. Setup test host and database separately; migrations reversible where feasible and backed up before changes. A simple deploy script optional; do not require Docker on production host. Local integration testing may use Docker MySQL/PHP or installed versions. No automated publishing of this app without owner authorization.

Sample environment values (placeholders, never commit actual secrets):

```dotenv
# server .env (outside public/)
APP_ENV=production
APP_URL=https://orchestrator.example.com
APP_PASSWORD_HASH=<provision-securely>
DB_HOST=localhost
DB_NAME=orchestrator
DB_USER=orchestrator
DB_PASSWORD=<secret>
PRIVATE_STORAGE_PATH=<non-public-path>
AUTH_TTL_DAYS=14
VAPID_PUBLIC_KEY=<public>
VAPID_PRIVATE_KEY=<secret>
```

```dotenv
# Mac worker .env.local (private)
CONTROL_PLANE_URL=https://orchestrator.example.com
WORKER_ID=<enrolled-id>
WORKER_SECRET_REF=<keychain-ref>
WORKSPACE_ROOT=/Users/owner/Workspace
MAX_CONCURRENT_SESSIONS=3
POLL_INTERVAL_MS=2500
GROK_ADAPTER=<verified-runtime>
AGENT_DATA_DIR=<private-directory>
```

Create safe sample config and separate enrollment/secret setup CLI. Use separate worker/database secrets, no actual provider key in repo. Prefer independent per-process credential injection only if provider requires it; do not inherit all host env secrets into tool processes, and sanitize environment. Disable auto-update during active native sessions where supported and pin tested versions; add deliberate compatibility check after upgrades.

### 17.2 Operational UX

The owner's desired lifecycle is manual: start worker, work from any device, stop with Ctrl+C. No mandatory macOS launchd setup, background daemon installer, VPN, native application or cloud worker. Document how to keep Mac awake during long runs; not guarantee sleep/wake recovery beyond supported introspection. Restart worker manually; all server-side queue/history survives.

- Health check: configuration, HTTPS, worker enrollment, inventory, filesystem scope, provider version/capabilities, billing profile, model list, DB migrations and push setup.
- Server/worker compact structured logs with correlation id and redaction, bounded rotation; no raw tool trace, secrets, reasoning or password.
- Local and remote backups with restore drill: MySQL + private attachments + local SQLite/native store, not keys in plaintext. If native store missing after restore, retain remote history but show session-context loss; new session/handoff requires explicit action.
- Document common failures: disconnected Mac, quota exhausted, expired key, unsupported native mode/question, stale answer, missing root, dirty repo, lock, bad attachment, push disabled, host SSL/DB issue. No false success badge.
- Security review for public-domain host, installation secrets, owner browser storage, remote commands and agent config hooks. Make dependencies auditable (lockfiles, license and vulnerability checks). Upgrade provider adapter with actual regression smoke tests.

## 18. Optional/earlier discussed workspace knowledge without context pollution

Support designated persistent global and project master conversations as a small organizational feature (pin or mark one session per scope), not a different kind of agent process. They can brainstorm across approved scope, record decisions, produce .plan.md artifacts and initiate explicit work through the owner. Regular sessions remain isolated; no transcript from an independent conversation automatically feeds its master. Allow owner to explicitly mark a decision/summary as relevant to project or workspace.

Earlier discussed Git-backed long-term knowledge can be implemented as a private Markdown repository selected from the workspace. Structure suggestions:

```text
workspace-memory/
  workspace/overview.md
  workspace/strategy.md
  workspace/repositories.md
  ideas/
  decisions/
  projects/<id>/overview.md
  projects/<id>/decisions/
  projects/<id>/plans/
```

Expose explicit save/search operations; reuse local Markdown index/search such as QMD or simple SQLite FTS before adding embeddings. Index locally, restrict search to authorized scope, inject short relevant excerpts only on request, never upload entire memory with every turn. Git commits/pushes under same explicit policy. No credentials, full agent logs or sensitive traces in memory. Previous idea of a master agent autonomously delegating many subagents can later be a distinct opt-in feature; never part of serial workflow execution. Do not gate completion of the required web orchestrator on a future semantic search or autonomous delegation expansion. If the owner elects to implement the memory extension, use Step 31 as its bounded scope.

---

# PART III — 34 SEQUENTIAL IMPLEMENTATION STEPS

Execute the following steps in numeric order. Each step is a separate coding-agent task and a separate reviewable change set. The complete specification in Parts I and II and the acceptance matrix in Part IV remain binding. The step descriptions below identify the implementation boundary, not a reduction of the underlying requirements.

## Execution protocol for every step

1. Read the entire master plan, the explicitly requested step, previous step receipts, and the relevant code.
2. Check prerequisites. Do not start a later step or silently assume an unresolved provider, security, or deployment requirement passed.
3. Implement all tasks in the step, including new migrations, error handling, tests and documentation needed for that step. Keep fixture and production paths separated.
4. Run relevant unit, integration, and, where required, real provider/device tests. A mock proves only application logic, not real provider support. Use temporary Git repositories and authorized, inexpensive provider calls.
5. Review the change against the step's exit gate and all referenced product requirements. Fix regressions. Record exact commands/results, changed behavior, unresolved limitations, migration instructions and any not-run tests in `docs/progress.md`.
6. Report one of: **PASS**, **BLOCKED** (with missing prerequisite or failing criterion), or **NOT APPLICABLE** (only for the explicitly conditional knowledge extension in Step 31 when the owner confirms it is out of scope). Never claim a pass on the basis of unverified or simulated functionality. If a real test requires the owner's credentials, access or device, explain what is needed and pause at the gate.
7. Commit the step's own changes only when authorized by the owner; do not push unless instructed. Stop and wait for the owner to request the next step.

Use the current repository as cumulative working state; each step assumes prior required steps passed. A step may reuse infrastructure produced earlier without repeating unrelated implementation. After each four completed steps, the owner may request a separate integration review and commit; this is a development procedure, not a hardcoded workflow feature. Follow the greenfield design rather than introducing migration/refactoring tasks that assume an existing product. No step should install a predefined custom workflow into production.

The executable sequence is:

| Step | Deliverable |
|---|---|
| 01 | Provider contract and subscription/billing validation |
| 02 | Native sessions, multi-root isolation and recovery feasibility |
| 03 | Native human interaction and integration feasibility sign-off |
| 04 | Monorepo, local development and shared contracts |
| 05 | Owner authentication and worker enrollment |
| 06 | Worker transport, queue primitives and workspace inventory |
| 07 | Multi-root projects and global session organization |
| 08 | Persistent turns and minimal chat with fixture runtime |
| 09 | Real local Grok adapter and native context |
| 10 | Native model/mode, artifacts and global operations |
| 11 | Durable native interaction bridge |
| 12 | Permission/clarification UI and inbox |
| 13 | Native plan review and live interaction acceptance |
| 14 | Multi-repository locking, commit and push safety |
| 15 | Generic workflow schema and versioned persistence |
| 16 | Workflow editor and custom composer modes |
| 17 | Workflow validation, preview and publication acceptance |
| 18 | Durable interpreter, execution state and run creation |
| 19 | Serial prompt materialization and real agent dispatch |
| 20 | Workflow run control, progress and sequence acceptance |
| 21 | Dynamic file discovery and resolved attachment references |
| 22 | Variables, expressions, loops and conditions |
| 23 | Nested workflow UI and dynamic-loop end-to-end acceptance |
| 24 | Crash-safe journal, lease and dispatch reconciliation |
| 25 | Long-lived waiting, retry and recovery across interruptions |
| 26 | Long-run fault-injection and concurrency acceptance |
| 27 | Local credential profiles and entitlement-aware model controls |
| 28 | Authorized failover, quota and budget acceptance |
| 29 | Responsive mobile PWA and Web Push |
| 30 | Private uploads, plan previews and local voice transcription |
| 31 | Workspace/project knowledge extension (conditional owner scope) |
| 32 | Security, isolation and privacy release audit |
| 33 | Reliability, performance, backup and deployment preparation |
| 34 | Full acceptance, real-device verification and owner handoff |

## Step 01 — Provider contract and subscription/billing validation

**Depends on:** owner-provided access to an existing supported Grok Build subscription and the local environment, where needed.  
**Specification:** sections 3, 7, 11, 17 and Appendix A.

**Tasks**
- Inspect installed CLI/SDK versions, package types, official authentication and current provider documentation; pin candidate versions.
- Record a capability matrix comparing supported local session create/resume, native Agent/Plan modes, model options, multi-root, attachments, interaction events, permissions, usage, credentials and recovery. Mark documented versus actually proven versus unsupported.
- Build a small throwaway local smoke harness for supported user credential/log-in. Confirm a tiny authorized test uses the intended existing plan allowance rather than separately billed generic inference; document dashboard/metadata evidence and uncertainties. Check no-overage controls, model inclusion, and supported auth/entitlement references.
- Probe usage metadata/error classification; distinguish transient throttling, quota exhaustion and auth failure. Simulate credential errors, do not exhaust a paid account. Do not assert personal account quota aggregation is permitted.
- Check candidate PHP host versions/extensions, MySQL transaction support, HTTPS, private storage and web push connectivity where access is available.

**Deliverables:** pinned candidate versions, redacted smoke harness, initial `docs/provider-capabilities.md` and host checklist.  
**Exit gate:** genuine native agent test authenticated through supported plan access, billing path sufficiently verified; candidate transports and blockers explicitly recorded. No product implementation resumes on an unverified billing assumption.

## Step 02 — Native sessions, multi-root isolation and recovery feasibility

**Depends on:** Step 01.  
**Specification:** sections 4.3, 5, 6, 7, 10.4, 12.

**Tasks**
- Using a small native adapter spike, create two independent sessions; send two separate turns to one and prove native context continuity; create a clean session and prove no previous conversation history. Test model switch, native Plan Mode output/artifact and Plan-to-Agent switch.
- Create two temporary repositories, forbidden sibling and read-only root. Test actual tool and shell reads/writes, symlinks, subprocesses and Git paths. Prove real multi-root read/write confinement, not just prompt instructions or cwd. Evaluate supported OS/container/ACP mediation if necessary.
- Test native session resume following idle restart, interrupted active turn, final response and stop reason. Use fixture commit and test how to reconcile ambiguous side effects. Establish boundaries of safe recovery.
- Test supported file-reference attachment behavior. Capture native identifiers/checkpoint persistence and account ownership restrictions without leaking secrets.

**Deliverables:** native session/isolation/recovery proof tests, updated capability matrix, candidate isolation ADR.  
**Exit gate:** two actual serial prompts in one native session, fresh context isolation, real Plan artifact, safe access to multiple roots and verified forbidden read/write blocking. Supported idle resume proven; uncertain in-flight behavior documented. Missing mandatory confinement or continuity blocks downstream work.

## Step 03 — Native human interaction and integration feasibility sign-off

**Depends on:** Steps 01–02.  
**Specification:** sections 7, 8, 11 and 17.

**Tasks**
- Trigger native clarification with structured choices, native permission request, and native plan approval. Round-trip actual provider request ids and answers in the proof client, including supported multiple/custom answers, denial/cancellation and request-changes.
- Leave a native interaction waiting; disconnect/reconnect the test client without killing the agent. Verify same native turn continues. Test provider timeout/restart behavior; distinguish stale requests from live ones.
- Test credential selection/failover on permitted profiles with supported methods and fixture failures; if real approved alternate identity available, verify safe boundary reauthentication/context compatibility without deliberately exhausting quotas. Record what cannot be proven or permitted.
- Finish host compatibility checklist and formal transport decision. Ensure selected transport can satisfy native interaction, modes, session persistence, billing, scope and attachments together; no undocumented methods or simulated native requests.

**Deliverables:** final feasibility ADR, end-to-end proof harness, versioned capability matrix with exact evidence and limitations.  
**Exit gate:** actual native Plan/Agent, structured questions, permission and plan review, correct entitlement, scoped local multi-repo access and serial context have supported/proven paths. If a required native capability is unavailable, stop and document blocker. Arbitrary cross-account quota aggregation is not assumed; any unsupported or unverified deployment expectation remains blocked.

## Step 04 — Monorepo, local development and shared contracts

**Depends on:** feasibility sign-off in Step 03.  
**Specification:** sections 3, 16, 17.

**Tasks**
- Create the monorepo with Vite React/TypeScript frontend, PHP routed API, Node worker CLI, shared contracts and test fixtures; package lockfiles and reproducible commands.
- Set up local MySQL, migrations and schema versioning, typed JSON response envelope and errors, health endpoint, config validation, .env examples, lint/typecheck/test/build and CI-friendly commands.
- Build a distinct responsive UI shell with routing and accessible loading/error states; no fake session features.
- Document development, production host and local worker setup; add architectural decision records.

**Exit gate:** web/PHP/worker independently build/test; PHP migrations against supported DB succeed; one PHP-to-TypeScript API smoke test works; no secrets committed.

## Step 05 — Owner authentication and worker enrollment

**Depends on:** Step 04.  
**Specification:** sections 4.1–4.2, 15, 16.

**Tasks**
- Implement single-password login, secure hash from server env, 14-day hashed opaque tokens and cookie flags, session checks, logout/device revocation/password rotation, expiry, CSRF, Origin validation, brute-force throttling, secure response headers.
- Implement separately authenticated enrolled worker identity and secret, protected browser/worker routes, private file storage and restrictive public document root. Add enrollment/setup command and redacted logs.
- Implement login/device screens and authentication failure handling; ensure browser expiration does not affect execution state.
- Test valid and wrong passwords, two devices, refresh/restart, revocation, expired tokens, throttling, CSRF and browser/worker credential misuse.

**Exit gate:** two clients share protected service with persistent login; unauthorized requests fail; worker credentials cannot act as owner cookies and vice versa; no leaked secrets in frontend bundle, routes, logs or public paths.

## Step 06 — Worker transport, queue primitives and workspace inventory

**Depends on:** Step 05.  
**Specification:** sections 3, 4, 5.1, 10.3, 16.

**Tasks**
- Implement manual start/stop Node worker, heartbeat/epoch, outbound REST polling, capacity-based atomic claim, lease renewal/fencing, durable local SQLite journal/outbox and idempotent normalized events. Add minimal reconciliation and offline state.
- Implement locally configured workspace root, stable folder mapping, bounded discovery/exclusions, canonical path checks and proven Step 02 isolation guard. Publish metadata/revisions only.
- Create worker status/setup and last-seen inventory UI; manual refresh and offline cached inventory. Test safe non-agent fixture command while worker stopped, then restart.
- Cover duplicate claim, lost ack, stale epoch, traversal/symlink, unauthorized command and invalid scope. Establish worker process interlock.

**Exit gate:** safe command enqueued remotely while offline executes once in fixture after restart; results visible on both clients; duplicate/fence tests pass; no inbound Mac networking and no unauthorized paths.

## Step 07 — Multi-root projects and global session organization

**Depends on:** Step 06.  
**Specification:** sections 5, 6.1, 15, 16.

**Tasks**
- Implement workspace/project CRUD, multi-select roots, one primary, read-only/read-write access, optional instructions/model defaults, stable scope revisions; canonical paths resolved locally.
- Create global workspace conversations and project session containers with immutable scope snapshots; support supported explicit rebind while idle or fresh session.
- Build desktop/mobile project/session navigation; rename, archive/restore and offline cached folder selection. Queue folder create/clone actions with restricted destination/authorization; connect native execution in Step 10.
- Handle renamed/missing folder and project scope edits without widening a live session. Support global root without granting it to project sessions.

**Exit gate:** create four-root and overlapping projects; new sessions use exact selected scope, retain no previous chat; archive reversible; missing/moved roots fail closed; offline project creation shown on both clients.

## Step 08 — Persistent turns and minimal chat with fixture runtime

**Depends on:** Step 07.  
**Specification:** sections 6, 10, 15, 16.

**Tasks**
- Implement durable messages/turns/commands, per-session FIFO, independent session status and archive, manual send with idempotent client message id, queue inspection and model/native-mode selection surface.
- Build minimal transcript (user prompt, final assistant response, status, duration, error, usage where known), incremental change cursor polling, reload/reconnect behavior and mobile-friendly composer. Do not store raw tool traces.
- Add a clearly test-only deterministic fake adapter and configurable concurrency scheduler; manual follow-ups queue behind the active turn.
- Exercise multiple sessions, duplicate submissions, browser close/auth expiry, worker offline and two-client synchronization. Stop/cancel and queue statuses reflect actual execution.

**Exit gate:** three fixture turns execute serially in one session, two independent sessions can progress concurrently, remote transcript/queue remains clean and durable when browser closes. This passes application plumbing only, not production Grok integration.

## Step 09 — Real local Grok adapter and native context

**Depends on:** Step 08 and proven Steps 01–03.  
**Specification:** sections 4, 6, 7, 10.4.

**Tasks**
- Implement typed production adapter based on chosen official local interface: probe, create, resume, send, inspect, cancel/close, normalized final response and terminal-state events, native id/local store, scoped process environment.
- Inject only supported authorized local credential reference; maintain native session scope and protect credentials; no silent runtime/provider substitutions.
- Implement native context preservation and resume when idle; extract final text and stop reason, retain bounded diagnostics, per-turn usage when reported, reject ambiguous result as uncertain.
- Test actual agent code edit in approved test roots and two separate prompts preserving context; new session clean. Maintain fake adapter only for tests. Until Step 14 locking is complete, restrict real mutation tests to controlled fixture repositories and do not expose unsafe concurrent writes.

**Exit gate:** actual native session serial turns, local edits and idle resume with correct billing and minimal final response in both clients; native context not reconstructed from remote transcript; verified scope guard active.

## Step 10 — Native model/mode, artifacts and global operations

**Depends on:** Step 09.  
**Specification:** sections 5.1, 6.2, 7, 13.1.

**Tasks**
- Expose verified model catalogue, native mode selection and supported per-turn overrides, standard defaults, capability-aware controls, no fallback to costly model. Persist chosen model and mode per turn.
- Wire real Plan Mode creation, plan save/reference and switching between native Plan and Agent; support native file references as proven, safe workspace-qualified plan path and bounded metadata.
- Implement global workspace agent folder creation and approved GitHub clone with confined destination and inventory refresh; do not let project agents obtain global access.
- Add test for native mode change in same conversation, plan artifact presence and attachment/reference, rejected model/mode choice, and root-scope restrictions.

**Exit gate:** actual native Plan and Agent operate in same session with confirmed model selection; local plan artifact referenced; global authorized clone/create works in fixture; unsupported capability blocked without invented alternative.

## Step 11 — Durable native interaction bridge

**Depends on:** Step 10.  
**Specification:** sections 7, 8, 10, 16.

**Tasks**
- Implement native request correlation and normalized events for question, tool permission and native plan review. Persist pending request before publishing; do not lose callback while browser closes.
- Model durable request, accepted answer, delivery, acknowledgement, revision and native epoch; implement secure worker/control and browser answer endpoints.
- Validate exact provider option identifiers, freeform cardinality, response semantics, dedup and cancel/denial; stale request cannot be approved. Preserve session and queue while waiting.
- Create safe notification outbox records and status projections; delivery to phone comes in Step 29. Test multiple concurrent waiting sessions, duplicate/conflicting answers, offline accepted answers.

**Exit gate:** real native interaction trapped durably and answered through the API to same turn; invalid, duplicate, stale or denied responses handled correctly. No auto-approval.

## Step 12 — Permission/clarification UI and inbox

**Depends on:** Step 11.  
**Specification:** sections 8.1–8.2, 14, 15.

**Tasks**
- Build clarification cards with grouped questions, actual options, single/multi-select, custom text when supported, validation, accepted/acknowledged indicators.
- Build permission cards with safe command/path context, provider-specific allow/deny and local policy; distinguish requests from chat followups.
- Add cross-project inbox of pending questions/approvals and direct navigation; poll for live changes, show blocked reason, two-device conflict handling.
- Test actual native question and permission from web UI (desktop and mobile layout), browser close and return; confirm same agent continues or correctly remains waiting.

**Exit gate:** live native questions and permissions round-trip through real UI with supported choice types, exact same session, no implicit approval. User answers visible on both devices.

## Step 13 — Native plan review and live interaction acceptance

**Depends on:** Step 12.  
**Specification:** sections 8.3–8.4, 6, 7.

**Tasks**
- Render native plan preview or approved bounded artifact, approve/request changes/cancel using supported response contract. Keep Plan Mode until the native lifecycle allows exit.
- Integrate plan request cards/inbox/status with durable queue, answer delivery and acknowledgement. Handle native mode transition and provider request invalidation; cancellation/denial never treated as approval.
- Test Plan creates clarification then actual plan review, answer/approve or request revision; browser can disconnect and reconnect while worker alive. Distinguish application approval gate from native provider permission.
- Test two independent sessions waiting and subsequent native turns. Record any provider timeout or unavailable interaction features as blockers.

**Exit gate:** native plan review, structured question, permission approval/denial all validated end-to-end from UI to same real agent. No mock accepted as proof of mandatory native functionality.

## Step 14 — Multi-repository locking, commit and push safety

**Depends on:** Steps 09–13.  
**Specification:** sections 4.3, 5, 12.

**Tasks**
- Implement canonical Git root/common-dir locks acquired in stable order, local interlock and dirty baseline snapshot; serialize overlapping writable roots, permit disjoint parallel sessions, keep read-only roots enforced.
- Implement explicit authorization, normal commit and push policy, per-repo receipts linking baseline/HEAD/branch/remote and no-op/changed outcome to logical turn. Never stage unrelated changes or private runtime files.
- Test partial multi-repo failure, wrong remote/branch, already-applied action, lost receipt, no-op, destructive command denied. Reconcile orphan locks. If owner requires same-repo mutating parallel sessions, implement approved isolated worktree behavior per specification; do not silently substitute worktrees.
- Verify local Git integration with native agent across at least two fixture repos and controlled test remote.

**Exit gate:** approved real edits and commits in two local test repositories, push to authorized test remote; disjoint writes parallel, overlapping writes serialized, read-only/dirty/unrelated files protected. Partial failure pauses rather than repeats or hides changes.

## Step 15 — Generic workflow schema and versioned persistence

**Depends on:** Step 14.  
**Specification:** sections 9.1–9.7, 16.

**Tasks**
- Define schema-versioned block tree, stable ids, prompt config, variables, expression/ref typed AST, loop/condition/approval definitions and bounded nesting/size. Shared schema fixtures PHP/TS.
- Implement definition CRUD, draft/published immutable versions, enable/archive/delete rules, list/duplicate and import/export with schema validation. Preserve historical versions. Database initially has zero custom workflow definitions.
- Define frozen version references and owner input validation; no hardcoded names, seeded Auto Plan or special scheduler branches.
- Implement focused tests of valid/invalid structures, version immutability, duplicate ids, bad variable references and archive semantics.

**Exit gate:** API/database supports reusable generic workflows and immutable published versions; invalid structures rejected; fresh installation contains no default workflow, including Auto Plan.

## Step 16 — Workflow editor and custom composer modes

**Depends on:** Step 15.  
**Specification:** sections 6.2, 9.1, 9.3, 15.

**Tasks**
- Build workflow list/create/rename/duplicate/disable, ordered block tree editor with accessible insert/delete/move, prompt textarea, native mode/model controls, result variable, attachment expressions and approval/retry settings.
- Implement UI draft saving/publishing, version history and responsive basic editor; custom definition list dynamically appears in conversation composer alongside native modes.
- Add parameter form, validation hints, input defaults and distinction between native mode and custom workflow id. While interpreter not ready, show truthful unavailable execution rather than simulate run.
- Test owner creates/edits three prompt blocks entirely via UI, chooses configured mode from desktop/mobile.

**Exit gate:** generic definition authoring and version selection work end-to-end; custom modes derive from database only; no predefined workflow needed.

## Step 17 — Workflow validation, preview and publication acceptance

**Depends on:** Step 16.  
**Specification:** sections 9.1, 9.5, 9.7, 15.

**Tasks**
- Complete static validation of block types, supported native options, known inputs, variable names/paths, branches and bounds; validate on server as authority, mirror useful errors client-side.
- Complete reviewed import/export, immutable published versions and dry-run preview of static sequence and uncertain dynamic totals; no arbitrary script evaluation.
- Make variable picker/attachment configuration and builder draft errors clear; test version update, malformed imports and unsupported native mode.
- Record schema documentation and actual fixtures; nested dynamic execution/UI completed in Steps 21–23.

**Exit gate:** complete basic workflow program can be created, validated, published, duplicated/reimported via UI and appears as custom mode; invalid definition does not publish; execution has not yet been claimed.

## Step 18 — Durable interpreter, execution state and run creation

**Depends on:** Step 17.  
**Specification:** sections 9–10, 16.

**Tasks**
- Implement authoritative PHP scheduler and durable workflow run with pinned version, original text/attachments/defaults/scope, stable execution ids, cursor/variable snapshots and transactional state transitions.
- On custom-mode send create original user message once and workflow run idempotently; deterministic pure steps advance boundedly, waiting jobs are materialized durably; keep browser-independent scheduler trigger.
- Implement sequential traversal and application approval block with durable gating, result storage and explicit successful/failed/cancelled/uncertain terminal semantics.
- Write deterministic state tests, version edit concurrency, duplicated start, repeated scheduler tick and initial queue reservation. No LLM orchestration.

**Exit gate:** frozen run persists across server restart; repeated requests/ticks cannot generate duplicate block runs; fixture sequence reaches correct persisted cursor; no browser timer required to advance.

## Step 19 — Serial prompt materialization and real agent dispatch

**Depends on:** Step 18.  
**Specification:** sections 6.2, 9.3, 10.1–10.3.

**Tasks**
- Implement prompt template resolution for supported basic variables, per-turn mode/model, attachment resolution, durable command/turn/message materialization, stable idempotency and FIFO reservation.
- Send one prompt at a time to the same native session; wait for successful native outcome and interactions before advance. Capture minimal final results/usage; no extra initial prompt or hidden subagent fan-out.
- Reserve workflow queue against manual messages; manual send waits after active run. Block on failed, uncertain, cancelled or unmet expected result. Distinguish provider successful response from verified Git assertion.
- Test actual small configured 3+ prompt run in same Grok session plus deterministic fake failure/duplicate events; ensure no unapproved model fallback.

**Exit gate:** actual separate serial native turns, visible final messages, same native context, failure stops following prompts, credentials/scope remain bound, no orchestration-time AI calls or subagents.

## Step 20 — Workflow run control, progress and sequence acceptance

**Depends on:** Step 19.  
**Specification:** sections 6.1, 10, 14, 15.

**Tasks**
- Build run detail/current block, completed and waiting prompt count, future known prompts and dynamic placeholders, current mode/model, errors and queued manual followup.
- Implement persistent pause at boundary, resume, cancel unsent jobs and safe native cancel; control states not tied to browser and no automatic rollback.
- Integrate application approval UI with inbox and notifications; handle pinned version changes, user-created custom-mode composer invocation and accurate turn counts.
- Test browser close during native run, reload on both clients, pause/resume, pending interaction and concurrent editing of definition.

**Exit gate:** a user-created serial workflow runs without browser, visible queue and checkpoints, paused/resumed safely; changes to workflow definition cannot mutate existing run; no next turn after failure/cancel.

## Step 21 — Dynamic file discovery and resolved attachment references

**Depends on:** Step 20.  
**Specification:** sections 9.4, 9.5, 13.1.

**Tasks**
- Implement discover_files command on worker with approved root, bounded glob, natural numeric sorting, min/max/contiguity constraints, explicit run directory and exclusion of master/unrelated plans.
- Persist structured refs, hashes/size and stable result list; handle missing, stale or changed files with explicit policy and user-visible failure. No LLM call to find/count files.
- Attach dynamically resolved files by approved native reference; validate supported format/size/scope at dispatch. Add expected artifact/result validation and basic discover block UI.
- Test filenames 01/02/10, duplicate indices, empty list, symlinks, wrong root, stale hash, master excluded; small real provider attachment check.

**Exit gate:** prior generated plans discovered as ordered frozen array, correct item attached to native prompt, no unsafe file traversal or silent substitution.

## Step 22 — Variables, expressions, loops and conditions

**Depends on:** Step 21.  
**Specification:** sections 9.2, 9.5–9.7, 10.2.

**Tasks**
- Implement schema-validated expression evaluator, bounded variables/scopes, interpolation that never recursively interprets user text, assignments, array helpers and every-N integer predicate; no eval.
- Implement nested for_each frames, snapshot arrays, 1-based index, conditions, persisted branch decisions and scoped outputs; limit items/turns/depth, pause rather than silently skip.
- Generate each loop's child prompts dynamically in exact order using stable traversal ids; process non-prompt blocks without increasing agent turn count. Support current-item and last-N attachment expressions.
- Test N=0, 1, 4, 5, 10, nested loops/branches, unknown vars, invalid types, modulo zero, max cap, skipped branches, repeated scheduler ticks and cursor replay.

**Exit gate:** deterministic interpreter executes generic nested control flow across persisted state; exactly three Prompt blocks execute per loop item when configured; every-four predicate triggers at correct completed iteration indices; no model scheduling calls.

## Step 23 — Nested workflow UI and dynamic-loop end-to-end acceptance

**Depends on:** Step 22.  
**Specification:** sections 9, 10, 15.

**Tasks**
- Complete builder controls for discover_files, assignments, conditions (including every-N), nested loops, actual item variables, dynamic attachments, validation and preview of unknown counts.
- From UI only, configure test workflow analogous to owner's intended use case with numbered test subplans (not a production seed), 3 prompts per item and periodic review.
- Exercise N=10 fixture count: 30 loop turns; periodic reviews at 4 and 8; total 38 or 40 depending explicitly configured extra commits. Run small real agent workflow with actual generated plan refs and serial turns, not exhaustive paid 38-turn run without authorization.
- Verify visible queue, frozen version, edit/duplicate behavior, current iteration, dynamic projections. Ensure application starts empty on fresh install.

**Exit gate:** owner can implement their own methodology entirely through UI; tests demonstrate accurate dynamic prompts and native reference semantics, no hardcoded Auto Plan logic or predefined mode.

## Step 24 — Crash-safe journal, lease and dispatch reconciliation

**Depends on:** Step 23.  
**Specification:** sections 10.3–10.4, 12, 16.

**Tasks**
- Complete local dispatch journal/outbox/replay, worker epoch/fence recovery, session/turn reconciliation using official native evidence; detect unknown external side effects.
- Fault-inject before dispatch, after dispatch/before ack, after local commit, after final result/before PHP ack. Preserve durable receipts and prevent duplicate commands or commits.
- Reconcile local Git receipts/remote approved refs and orphan locks. Distinguish never started, known complete, active, interrupted and uncertain. Retain all pending jobs.
- Implement safe recovery UI action and explicit fresh-session handoff only if native resume not possible; never claim identical context or automatically replay stale approval.

**Exit gate:** fixture crash scenarios preserve queue and completed actions; accepted duplicates do not advance twice; ambiguous real effects stop for reconciliation. No false exactly-once external side-effect promise.

## Step 25 — Long-lived waiting, retry and recovery across interruptions

**Depends on:** Step 24.  
**Specification:** sections 8.4, 10.4, 11.

**Tasks**
- Complete persistent waiting interactions and answer delivery/replay after worker or network interruption, request epoch reconciliation and provider timeout handling; no application timeout solely due to browser closure.
- Separate user pause, quota pause, worker offline, severe errors and uncertainty. Retry only provably safe transient transport/pure operations with bounded backoff.
- Ensure shutdown/startup resumes durable cursor when safe; record unresolved native request as stale/needs-recovery, preserve owner intent and establish equivalent authorized recovery.
- Test lost answer acknowledgement, answer while worker unavailable, browser auth expiration, PHP restart and queued manual messages. Real native long wait/resume as supported.

**Exit gate:** user can answer later and queue continues without losing requests; stale native callback cannot receive new approval; unsupported crash recovery surfaced, pending jobs retained.

## Step 26 — Long-run fault-injection and concurrency acceptance

**Depends on:** Step 25.  
**Specification:** sections 8, 10, 12, 19 A11–A17.

**Tasks**
- Execute 50+ fixture serial turns with browser closed; block at third turn on required user response, reconnect later, answer once and verify remaining order through completion.
- Inject server restart, worker kills, network interruption, duplicate workers, loop advancement race and Git side-effect receipt loss. Include concurrent disjoint sessions and queued manual followups, cap concurrency.
- Verify state projection, no hidden extra turns, notification/inbox records, no duplicate execution/answers; real small provider waiting and recovery checks to documented limits.
- Add regression test suite and recovery protocol documentation.

**Exit gate:** full 50+ turn durable workflow completes correctly in tests or visibly blocks only for genuine unresolved conditions; no silent queue loss, duplicate commit, stale permission, or fabricated exactly-once guarantee.

## Step 27 — Local credential profiles and entitlement-aware model controls

**Depends on:** Step 26; feasibility evidence Steps 01–03.  
**Specification:** sections 4.2, 11.1–11.2.

**Tasks**
- Implement local secure profile setup/CRUD and masked aliases; supported user credential/log-in only, Keychain/private secret handling, no raw secret in PHP, browser remote storage, prompts or inherited arbitrary environment.
- Publish non-secret profile capability/health metadata and verified account/allowance identity where available. UI can select registered profile manually. Treat shared-pool keys as one allowance.
- Implement model allowlist, permitted speed/effort, default first-party standard, no silent paid model routing; enforce policies at local dispatch.
- Add usage record source/unknown/nullable cost semantics, status display and owner budget settings; verify supported provider-side spending policy.

**Exit gate:** multiple local credentials configurable/selectable within supported authorization, metadata correct, secrets never reach host, unknown remaining quota not invented, model restrictions enforceable.

## Step 28 — Authorized failover, quota and budget acceptance

**Depends on:** Step 27.  
**Specification:** sections 10.4, 11.

**Tasks**
- Implement account-aware health/admission, classify errors from supported metadata, safe capacity selection among eligible authorized profiles, quota pause/reset retry.
- Switch only at verified safe boundary and with supported session authorization/context compatibility; if impossible disclose need for explicit rehydration, preserve queue, never duplicate ambiguous turn or rotate to circumvent rate limits.
- Enforce limits and no unintended paid fallback; if exact quota not exposed, show unknown and fail closed when strict budget policy requires it.
- Test shared-pool aliases, invalid credentials, throttle, actual exhausted allowance signal in fixture, no alternative, eligible permitted failover, mid-turn uncertainty. Tiny real eligible credential checks only if available, without deliberate exhaustion.
- Record any unavailable specific subscription arrangement as release/deployment blocker; do not claim every separate paid personal account can be aggregated.

**Exit gate:** permitted profile failover with verified session continuity or explicit safe recovery, no duplicate work, quota blocked and reset behavior valid, no unapproved cost/rate-limit circumvention. Unsupported cross-account usage remains blocked rather than simulated.

## Step 29 — Responsive mobile PWA and Web Push

**Depends on:** Step 28.  
**Specification:** sections 8.4, 14, 15, 17.

**Tasks**
- Finish mobile layouts and installable PWA manifest/icons, safe service worker, responsive login/workspace/composer/inbox/run detail/builder; no caching of sensitive content after logout.
- Implement authorized push registration, VAPID, durable outbox, dedup, delivery attempts/retry, invalid subscription removal, device revocation, test button and deep links.
- Notify on native question/permission/plan approval, serious failure, quota blocked, final completion, optionally worker offline; suppress per-intermediate-turn notification flood.
- Verify on actual HTTPS host when authorized and real iPhone Home Screen app. Enable permission explicitly; locked/background notification delivery where supported. Tap opens matching request, login restored if expired, answer and verify native continuation. Inbox works even without push.

**Exit gate:** genuine iPhone push for native request and completion/error, two-way synchronization, correct secure deep link and recovery from expired auth. Record device/platform limits rather than claim untested push.

## Step 30 — Private uploads, plan previews and local voice transcription

**Depends on:** Step 29.  
**Specification:** sections 6.2, 9.4, 13, 14.

**Tasks**
- Complete authenticated multipart upload/download, hashes, private staging/retention, attachment picker/reference, bounded plan preview; enforce size/type/path and no accidental Git inclusion.
- Capture microphone audio via supported browser APIs, detect format, timer/cancel/error; queue private upload and local Whisper transcription on Mac, supported decoder/model, no default external inference spend.
- Insert transcript at saved cursor/draft revision without overwriting newer edits; user reviews and sends; offline transcription queued or OS dictation fallback. Delete transient audio safely.
- Test desktop and iPhone file uploads, generated plan attachment, malicious filename/oversize/private path, five-minute dictation, cancellation and pending worker offline; verify actual local transcription.

**Exit gate:** both devices can attach supported files and dictate at least five minutes when active; text arrives editable at intended cursor; correct plan preview/ref; no audio sent to coding agent by default.

## Step 31 — Workspace/project knowledge extension (conditional owner scope)

**Depends on:** Step 30.  
**Specification:** section 18.

**Tasks**
- Confirm with owner whether earlier discussed Git-backed workspace/project memory is in the delivered scope. It is not a dependency of today's required serial workflow engine; if excluded, record explicit NOT APPLICABLE and proceed without installing unnecessary semantic search or autonomous delegation.
- If included, designate pinned workspace/project master conversations, explicit promotion of selected content, private selected Markdown knowledge repository, safe save/search/local retrieval (simple FTS or QMD), scoped excerpts and approved Git commits.
- Keep ordinary sessions fresh; no auto-import of other independent chats. No secrets/tool traces, no automatic whole-memory injection, no autonomous subagent delegation inside workflows.
- Test remembered decision searchable from authorized scope and unavailable in unrelated project; explicit plan/decision commit policy.

**Exit gate:** if included, actual explicit scoped memory promotion/retrieval and Git policy verified. If excluded by owner, documented NOT APPLICABLE; no required step silently skipped.

## Step 32 — Security, isolation and privacy release audit

**Depends on:** Steps 01–30 and Step 31 scope decision.  
**Specification:** sections 4, 8, 11–14, 16, 19.

**Tasks**
- Full threat model and review of remote host controlling local Mac; test password/token handling, CSRF, XSS, Origin, endpoint separation, worker enrollment, scope validation, sandbox/child processes, approval and prompt injection, key handling.
- Inspect actual server bundle/document root, private uploads/secrets, database logs/backups, browser storage/service worker and push payloads. Validate all actual native paths respect scope and no cross-project/secret reads.
- Test Git allowlist/dirty state, destructive/unauthorized commands, provider paid model policy, stale requests, attachment traversal. Dependency review/secret scan.
- Fix security defects, rerun affected tests and record assessed residual risk/limits. Do not broaden privilege to pass tests.

**Exit gate:** no known high-severity security defects; all mandatory isolation, authentication and secret-handling acceptance checks pass on required actual host/runtime. Blocking security issue prevents release.

## Step 33 — Reliability, performance, backup and deployment preparation

**Depends on:** Step 32.  
**Specification:** sections 3, 10, 13–17, 19.

**Tasks**
- Run fault-injection suite again against final schema and code, profile 50–200-turn metadata, many sessions, bounded polling and host/worker usage. Optimize indexes, cursors, pagination, event retention and safe staging.
- Test backup/restore of MySQL/private artifacts and local journal/native store, missing local context handling without replay. Validate manual worker start/stop/restart, host config, migrations and production build/HTTPS.
- Document reproducible development/test/deployment steps, worker enrollment, password, credential setup, PWA, workflow builder, error/recovery, backup restore, logs. Verify host constraints; no deployment/commits/push without owner authorization.
- Run full automated PHP/TS tests, lint, typecheck, web build and integration suite; update progress and fix regressions.

**Exit gate:** final automated suite and restore drill pass, resource use bounded, deploy/operations instructions validated; no queue loss or falsely reported native state; production setup ready (authorized actual deployment only).

## Step 34 — Full acceptance, real-device verification and owner handoff

**Depends on:** Steps 01–33, all mandatory prerequisites passed.  
**Specification:** all Parts I–II and Part IV.

**Tasks**
- Execute the full final acceptance matrix A01–A30. Record test evidence by ID, commands, actual provider/tool/version and iPhone/desktop/host tests; mark PASS/BLOCKED/NOT RUN honestly. Re-run relevant checks after fixes.
- Demonstrate complete user journey on authorized real infrastructure: password login, create multi-root project, fresh native session, dictate/attach prompt, native Plan question/approval answered remotely, build and select owner-created generic workflow, serial dynamic execution without browser, controlled commit/push in fixture, quota/error recovery, notification and archive.
- Verify the production database has no preinstalled Auto Plan or other custom modes; example workflow created only by tester/owner explicitly, not seeded. Remove temporary test artifacts safely, not user files/history.
- Review all product requirements, leftover TODOs, documented limitations and actual provider constraints. Resolve every required failing/unverified condition or report release blocked; do not mark whole project complete just from automated fixture tests.
- Produce owner-facing handoff, final verification report, step receipts and known provider/account restrictions; commit only if authorized, no automatic push.

**Exit gate:** all mandatory A01–A30 outcomes verified with real evidence where appropriate, no unresolved required capability/security defect; optional section 18 status explicit. If any mandatory capability is missing (including native user interaction, entitlement, isolation, real remote/mobile, durable serial workflows), do not label implementation 100% complete. Owner can create Auto Plan entirely via builder after completion.

---

# PART IV — FINAL ACCEPTANCE AND HANDOFF

## 19. Final acceptance matrix (must be demonstrated, not assumed)

| ID | Scenario | Expected result |
|---|---|---|
| A01 | Two browsers login with correct password; wrong password/revoked/expired token | 14-day trusted device sessions persist across refresh; bad access denied |
| A02 | Browser credentials vs worker credentials | Each role can call only its permitted endpoints |
| A03 | iPhone creates project from last cached folder inventory while worker offline | Project visible desktop; queue waits and revalidates root on reconnect |
| A04 | One-, three-, four-root projects; global session | Exact scope, primary cwd, read/write boundaries; global can create folder/clone approved repo |
| A05 | New session after previous detailed conversation | Empty native conversation history, only project instructions/scope |
| A06 | Two sessions in disjoint repos | Parallel actual work; serial turns within each |
| A07 | Two overlapping writable sessions / read-only root / symlink | Mutation conflict serialized, forbidden reads/writes rejected; no unrestricted fallback |
| A08 | Native model picker and true Plan Mode | Provider confirms selected model and mode; real plan file/ref produced |
| A09 | Native Plan clarification with multi-choice/custom where advertised | UI shows actual questions, answers through phone, same agent resumes |
| A10 | Native permission deny/allow and plan review | Distinct human controls; no implicit approval; exact correlated request acknowledged |
| A11 | Phone closes browser mid-work; login expires | Workflow executes independently; later UI catches up |
| A12 | Awaiting user answer overnight | Queue/current interaction persist; later answer continues only same valid request; stale runtime case explained |
| A13 | New custom workflow via UI, no preseeded Auto Plan | Appears in composer, independently versioned |
| A14 | Run with dynamic N=10 and 3 turns per step, every 4 checks | 30 loop turns; exact ordered separate messages; 2 periodic checks at 4/8; final blocks correct |
| A15 | Nested loops, conditions, missing/zero items, changed plan | Deterministic documented behavior; invalid materialization pauses visible queue |
| A16 | Modify definition while running | Existing version unchanged; new invocation selects published version |
| A17 | Lost network/ack, second worker, kill/restart mid-run | Fencing, receipt reconciliation; no automatic duplicate side effect; uncertain state visible |
| A18 | Quota exhausted, eligible authorized alternative, no alternative | Safe failover or paused queue; no silent costs or unsupported cross-account restore |
| A19 | Different keys on same allowance, transient throttling | No fabricated separate capacity or rate-limit bypass |
| A20 | Multi-repo commit/push and partial failure | Local commits per repo, safe Git receipts, approved branch only, no force push; pauses on partial failure |
| A21 | Minimal transcript and database inspection | prompts/final text/status/interaction preserved; no raw diffs, full terminal traces or thinking |
| A22 | Attachment upload + generated .plan.md reference | Actual intended file delivered; wrong scope or stale file rejected |
| A23 | Dictation >5 minutes, insert after existing cursor | Local transcript arrives in correct draft, editable, not automatically submitted |
| A24 | Real mobile push for interaction and workflow completion | Secure deep link; notification permission required, background execution unaffected |
| A25 | User archives/restores chat | Hidden from active list, retained data and context; no repo deletion |
| A26 | Remote PHP host restart or worker stopped | Remote history/queue durable; no phantom execution; manual worker startup recovers |
| A27 | Agent/attachment prompt injection, out-of-scope path, upload traversal, XSS, CSRF, stolen/revoked session | Controls reject unsafe action and protect secrets; audit safe metadata |
| A28 | Provider/SDK upgrade or missing optional capabilities | Version/capability checks fail closed; no invented fallback |
| A29 | Backups and restore fixture | Restore remote state; distinguish lost local native context; safe recovery, no repeated commits |
| A30 | Empty fresh application | One-owner login, zero project/workflow seed records; user can configure everything through UI/local setup |

### Test layers

- Unit: expression evaluator, templates, schema validation, natural sort, frame traversal, state machines, retry classification, payload normalization, path canonicalization, token hashing, idempotency, cost metadata and safe Git parsing.
- Database integration (real compatible MySQL): uniqueness, transaction boundaries, lease concurrency, scheduler tick replay, answer races, notifications outbox, migrations/restore.
- Worker integration (fixture filesystem + fake adapter): chronological multi-turn flows, scope tests, local SQLite journal and outbox, failure injection, worker restart, Git fixtures. Tests must inspect final files/repo refs rather than only fake return statuses.
- Browser E2E: desktop/mobile viewport, login, project creation, queue, workflow editor and custom mode selection, reopening browser, answering structured requests, upload, archive, stale/conflicting actions, offline states and push registration. Use a real iPhone for actual installation, microphone and notification delivery.
- Real provider contract/E2E: mandatory Steps 01–03, 09–13, 19, 23, 24–28 and 34 subsets with a valid owner's subscription and test repositories. Record installed version, environment, genuine account billing evidence, actual native mode/questions/permissions, exact same-session turn behavior. Don't consume substantial token quota during regression tests unless owner explicitly authorizes.
- Security: threat model for a public web host controlling local code, least privilege and agent sandbox tests, secret-scanning, dependency review, OWASP relevant tests. No production deployment until blockers resolved.
- Performance: 50–200 turn workflow metadata, many sessions, long transcripts and 5-minute audio; bounded polling/event processing; multiple agents (within known provider limits). Database indexes and memory profile. Do not promise unlimited concurrency.

## 20. Definition of done and owner handoff

The required application is complete when the owner can start the local worker manually, log in to the same remote PHP-hosted responsive UI from a Mac or iPhone, create scoped projects and clean sessions, use the actual native Grok agent (including native Plan questions and approvals), attach/dictate prompts, create arbitrary workflow modes entirely through UI, and run a persistent serial loop independently of any browser through its conclusion. The application preserves pending queues, answers, and decisions when blocked, handles local multi-repository Git work safely, supports multiple authorized credential profiles and verifiable quota/budget behavior, and delivers mobile attention notifications.

The owner—not the coding agent—will then create their own Auto Plan workflow via the generic editor. Do not deliver a project where Auto Plan is the only custom mode, a hardcoded example, a built-in DB seed, or one giant prompt.

Deliver:
- working source repository, reproducible build/deploy instructions, .env examples without secrets, versioned migrations;
- supported adapter and capability evidence, real-provider limitations explicitly documented;
- complete tests and verification report with actual outcomes;
- local worker manual commands, private enrollment/credential setup, PWA install and notification instructions;
- generic Workflow Builder manual with blocks/variables/conditions/loops and illustrative example documentation only;
- recovery/security guide, backups, known failure conditions;
- step-by-step progress report with commit refs if authorized and any remaining blockers.

A polished UI with mocked questions, fake progress, simulated billing, arbitrary workspace access, or a volatile frontend-driven prompt chain is not done. Neither is an implementation that silently drops a blocked prompt, repeats a Git action after uncertainty, or relies on an unauthorized credential-switching scheme. Report exact missing upstream capability if the required adapter cannot support it.

---

## Appendix A — Reference documentation and verification caveats

Use these official references as starting points. Recheck installed package types and current documentation during Steps 01–03; product names/published npm package names may change. The following links were consulted in preparing the specification, but no real subscription calls, host deployment or device tests have been performed here.

- Grok Build TypeScript SDK: https://docs.grok.com/build/agents-window/sdk/typescript — local mode, additional roots, native conversation mode, model selection, streaming, local agent state, billing/usage and headless permission limitations.
- Grok Build CLI headless/ACP: https://docs.grok.com/build/cli/headless-scripting — machine interface, session continuation, streaming.
- Grok Build native Plan Mode: https://docs.grok.com/build/features/plan-mode and https://docs.grok.com/build/agents-window/agent/plan-mode — planning, user review and editor/TUI behavior.
- Grok Build modes and commands: https://docs.grok.com/build/modes-and-commands
- Grok Build permissions: https://docs.grok.com/build/features/permissions and https://docs.grok.com/build/agents-window/agent/security/run-modes — permission mode distinct from conversation mode and sandbox.
- Grok Build pricing: https://docs.grok.com/build/agents-window/help/account-and-billing/pricing
- Grok Build usage and limits: https://docs.grok.com/build/agents-window/help/models-and-usage/usage-limits
- Usage-based charges and overage controls: https://docs.grok.com/build/agents-window/help/account-and-billing/overages
- Agent Client Protocol overview: https://agentclientprotocol.com/protocol/v1/overview — prompt completion, permission requests, optional elicitation and negotiated capabilities.
- Happier's Grok capability notes (comparison only, not a dependency): https://docs.happier.dev/agents/grok and https://docs.happier.dev/agents/capabilities
- Apple Web Push: https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
- WebKit Web Push for iOS: https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- Git worktree reference: https://git-scm.com/docs/git-worktree (if implementing optional isolation).

**Outstanding verification:** exact native Plan questions and permission round-trip in official machine interfaces, strict macOS multi-root read/write confinement with supported Git access, availability of actual quota measurements and authorized failover across identities, and PHP host/iPhone push constraints. These are engineering and provider gates, not optional UX features. No proposed solution should claim them without evidence.

