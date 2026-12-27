# Recovery protocol

Agentator recovers from durable MySQL state, the worker SQLite journal, and Git receipts. It does not claim exactly-once native or Git side effects.

## Dispatch classes

| Class | Meaning | Automatic action |
|---|---|---|
| never started | No native send evidence | Retry the same command if the failure is transient transport |
| active | Native turn still running | Wait; do not send a second prompt |
| known complete | Journal or inspect evidence shows a terminal result | Replay the stored receipt once |
| interrupted | Process died after start without a terminal receipt | Mark recovering; do not auto-resend |
| uncertain | Ambiguous native or Git outcome | Mark recovering and keep the state visible |

A stale fence or stale epoch cannot post a new authoritative result. Duplicate worker events are accepted as duplicates.

## Waiting and answers

Persist the interaction before publishing it. Exactly one accepted answer is stored per request. Duplicate identical submissions return the existing receipt. Conflicting or stale answers return 409.

A waiting interaction does not expire because the browser closed, the owner logged out, or midnight passed. Provider timeout is distinct and becomes stale or needs-recovery. A stale native callback cannot receive a new approval. Never auto-approve.

If the worker process dies while a native request is waiting, the live callback is lost. The request is marked stale. Recovery is explicit. Fixture kill/restart covers the application path. Native continuation after worker death is unsupported.

## Server and worker interruption

PHP restart resumes from MySQL. Queued jobs, pending interactions, and workflow cursors survive.

Worker `SIGKILL` leaves claimed jobs pending or recovering. On startup the worker increments its epoch, reconciles open dispatches from the previous epoch, then claims new work. A second process that shares the same `AGENT_DATA_DIR` is rejected by the dispatch lock. A second start with the same worker identity, even from another data directory, bumps the epoch; the earlier process loses the fence and cannot post a new authoritative result.

Network loss between worker and host does not start a new workflow turn without a successful later claim. The worker process stays alive, retries transient control-plane failures, and replays the outbox. Outbox replay is idempotent.

Repeated scheduler ticks materialize one command per execution key. Loop advancement races commit one advancement.

## Git receipt loss

A commit or push may succeed before the server acknowledgement. The worker stores a baseline before mutation and a receipt after inspecting HEAD. On restart, a stored baseline without a receipt is reconciled from the current HEAD. After that recovered receipt is posted, an orphan lock is released if the work tree is clean. The worker does not retry a commit blindly and does not force-push. Unrelated pre-existing dirty files are not staged.

If the receipt is missing and the outcome is ambiguous, the session stays recovering or otherwise visible. Exactly-once Git is not guaranteed.

## Concurrency

`MAX_CONCURRENT_SESSIONS` caps admission. Extra ready sessions queue. One session never runs two native turns at once. Manual messages stay behind a reserved workflow segment.

Disjoint writable repositories may run in parallel under the cap. Overlapping writable roots serialize, including fixture turns. Direct working-directory mode plus serialization is the safe path.

## Mac sleep and wake

Keep the Mac awake with a supported sleep inhibitor such as `caffeinate` during long runs. Sleep/wake recovery is not guaranteed beyond supported native introspection. Local file and agent work cannot occur while the Mac is off. Queued work survives. Restart the worker manually after sleep or process death.

## Backup and restore

Dump MySQL and copy private attachments, the worker `journal.sqlite`, and the native Grok store before schema changes or host moves. Keep dumps outside the public document root. Do not store provider keys, worker secrets, `auth.json`, or VAPID private keys in plaintext backups. `backup.php` skips those secret files.

Restore remote MySQL and attachments first, then copy the journal and native store back when `AGENT_DATA_DIR` and `GROK_HOME` are set. Re-provision worker secrets and cached login after restore. If the local journal or native store is missing, keep the remote history and mark session-context loss. Resume is refused with `native_session_unrestorable`. A new session or explicit handoff is required. Restore does not replay Git commits, native prompts, or stale approvals.

## Common failures

| Failure | What stays true | Owner action |
|---|---|---|
| Disconnected Mac / worker stopped | Remote queue and history survive. No phantom running native turn is claimed after lease expiry. | Start the worker manually. |
| Quota exhausted | Session pauses. Queued follow-ups stay queued. | Wait for a confirmed reset or switch an authorized profile. |
| Expired key / auth failed | Profile health becomes `auth_failed`. No silent fallback. | Replace the local credential. |
| Unsupported native mode or question | The request fails closed. No invented mode. | Use a verified mode or answer the stored request. |
| Stale answer | 409. The later callback is not approved. | Recover explicitly. |
| Missing root | Inventory marks the folder unavailable. Scope stays frozen. | Restore the folder or rebind an idle session. |
| Dirty repo | Session pauses as `dirty_baseline`. Unrelated files are not staged. | Approve or clean by hand. |
| Lock | Overlapping writable roots serialize. | Wait or stop the other session. |
| Bad attachment | Hash, size, type, or path checks fail. | Upload a valid file. |
| Push disabled | Inbox remains authoritative. | Re-enable notifications if wanted. |
| Host SSL or DB issue | Health/diagnostics degrade. Mutations fail closed. | Fix the host certificate or database, then retry. |

## What is not claimed

- Exactly-once provider prompts
- Exactly-once Git commits or pushes
- Native wait survival across worker process death
- Genuine iPhone Home Screen push delivery until the owner performs A24
- Production HTTPS host recovery until host access exists
