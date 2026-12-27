# Workflow builder

Workflows are user-created, database-backed programs of sequential blocks. There are zero preinstalled custom workflow definitions. Open **Workflows**, create a definition, validate it, then publish an immutable version. Production starts empty. Auto Plan is not a built-in workflow, seed record, reserved mode, hardcoded prompt chain, or special execution path. The owner will create Auto Plan through the generic builder after the editor exists. Tests may create temporary definitions. Production starts empty.

Step 15 stores and validates definitions. Step 16 adds the Workflows editor and composer custom modes. Step 17 makes the server the authority for validation, adds reviewed import/export, and adds dry-run preview. Step 18 adds the durable interpreter and run creation. Step 19 resolves prompt templates and dispatches one native turn at a time. Step 20 adds run progress, pause, resume, cancel, approval inbox rows, and pinned-version isolation. Step 21 discovers generated plan files. Step 22 executes nested loops and conditions. Step 23 completes the nested builder forms, unknown-count preview, and in-progress queue.

## Schema version 1

The documentation JSON Schema lives at `packages/contracts/schemas/workflow.schema.json`. PHP and TypeScript validators remain authoritative and must agree on every shared fixture.

A program is JSON with:

- `schemaVersion`: `1`
- `name`, optional `description`
- `inputs`: declared owner inputs
- `blocks`: ordered block tree

Bounds: 48,000 JSON bytes, 200 blocks, nesting depth 8, expression depth 8, template length 16,000, 32 inputs. Excess is an explicit error.

Stable block ids match `^[A-Za-z][A-Za-z0-9_]{0,63}$` and are unique within a version.

### Inputs

Each input has `name`, `type` (`string`, `bool`, `number`, `array`, `object`), `required`, and optional `default`. Input names cannot reuse built-ins. Runtime value checks against a started run belong to Step 18.

### Built-ins

Read-only: `userPrompt`, `userAttachments`, `runId`, `sessionId`, `projectId`, `primaryRoot`, `startedAt`, `defaultModel`.

Loop bodies also see `itemVar`, `iterationIndex`, `totalIterations`, `completedIterations`, and `currentItem`. `iterationIndex` is 1-based. `completedIterations` counts successfully completed loop items. After the configured successful blocks of the current item, the every-N check sees the current item as completed.

### Templates

Templates interpolate `{{userPrompt}}` or `{{step.relativePath}}`. Unknown roots and unresolved nested paths pause the run before dispatch. File refs expose `rootId`, `relativePath`, `basename`, `contentHash`, `size`, and `numericIndex`. A scalar or array cannot be walked as an object. Null renders as `null`. User text is not recursively interpolated.

### Expressions

Typed AST objects use `literal`, `var`, or `op`. Supported operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `add`, `sub`, `mul`, `div`, `mod`, `length`, `slice`, `lastN`, `present`. Every-N checks use `completedIterations % N == 0` after the successful blocks of that iteration. N must be a positive integer. N=0 is a validation or runtime error. `slice` uses a 0-based start and an exclusive end. For a 1-based `iterationIndex`, the last four completed items are `slice(subplans, iterationIndex - 4, iterationIndex)`. `lastN` takes a positive count and returns that many trailing items. Both reject out-of-range values. Invalid types and unknown variables are errors. There is no eval, import, shell, or SQL.

### Block kinds

| Kind | Stored fields |
|---|---|
| `prompt` | `label`, `template`, `nativeMode` (`inherit`, `agent`, `plan`, or another advertised mode id), optional `model`/`speed`/`effort`, `attachments` as one expression or a list, `includeUserAttachments`, `saveResultAs`, `resultType`, `expectedArtifacts`, `acceptanceRequired`, `timeoutMs`, `retryPolicy`, `waitForUser`, `requirePlanReview`, `requireApprovalBeforeNext`, `autoProgress`. Credential and project scope cannot be changed. `autoProgress` is stored only; it does not approve native requests. |
| `discover_files` | `root`, `glob`, `sort` (`natural`, `name`, `numeric`), `saveAs`, `minItems`, `maxItems`, `requireContiguousIndex`, `exclude`, `runDirectory`, `masterBasename` |
| `prompt` plan copy | optional `planDirectory` copies a native plan artifact into an approved `.plan.md` directory and records source and destination hashes |
| `set_variable` | `name`, `value` expression |
| `for_each` | `items` ref, `itemVar`, child `blocks`, optional `maxItems`, optional `exportVars` that survive loop exit |
| `if` | `condition`, `then`, optional `else` |
| `approval` | optional `template`, `saveAs`, `decisions` |

Unknown fields are rejected, including `eval`, shell, SQL, and import keys. Input defaults must match the declared type.

Native mode ids are not workflow definition ids. Persistence does not reserve `agent` or `plan` as built-in workflows.

### Static validation

The server is authoritative. Draft save, import, publish, and `POST /api/v1/workflows/validate` all re-run the same checks. The client mirrors useful errors for editing speed; a client-only success cannot publish.

Validation covers schema version, documented block types, unique block ids, prompt templates, declared inputs, legal variable names and paths, lexical scope, expression operators, bounds, and attachment expressions. `for_each.items` must be a variable path. Attachment values must be refs or expressions, not raw filesystem paths. Native mode must be `inherit` or a currently advertised mode. A model override must be `inherit` or a verified catalogue id. Speed and effort stay `inherit` when the installed runtime does not expose them. Unsupported values are errors; they are not silently substituted.

Publish additionally requires at least one block, child blocks inside `for_each`, a non-empty `then` or `else` list, and approval decisions. `if` conditions must be boolean expressions. `for_each.items` must resolve to an array. Division or modulo by a literal zero cannot publish. Impossible literal branches are rejected.

There is no eval, user script, or template execution.

## Persistence

`workflow_definitions` stores name, description, current version, enabled/archive flags, draft JSON, and revision.

`workflow_versions` stores immutable published program JSON, unique on `(definition_id, version)`. Foreign keys do not cascade-delete versions.

`workflow_runs`, `workflow_block_runs`, and `workflow_variables` store frozen execution state. Schema version is 15 after interaction command-scope uniqueness.

Publish copies the validated draft into the next version integer. Later draft edits do not mutate published JSON. Duplicate creates a new id, copies the draft only, and rewrites the draft name to the copied definition name. Archive keeps historical versions readable. Hard delete is allowed only when no version has been published.

## API

Browser-owner routes, not worker routes:

- `GET /api/v1/workflows` list/search with cursor pagination and enabled/archive filters
- `POST /api/v1/workflows` create a draft
- `GET /api/v1/workflows/:id`
- `PATCH /api/v1/workflows/:id` rename, describe, save draft, publish, enable/disable, archive; requires `expectedRevision`
- `POST /api/v1/workflows/:id/duplicate`
- `DELETE /api/v1/workflows/:id` only if unpublished
- `GET /api/v1/workflows/:id/versions/:version`
- `POST /api/v1/workflows/import` validates and writes a draft; it does not publish
- `GET /api/v1/workflows/:id/export?source=draft|version`
- `POST /api/v1/workflows/validate` checks a program or a stored draft/version and returns `{ valid, errors[], preview? }`

Validate is authenticated, payload-bounded, and does not write a definition or a run. Request fields: `program`, or `definitionId` plus `source` (`draft` or `version`) and `version`, optional `publish`, optional `sampleInputs`, optional `sampleResults`. Errors include `path`, `code`, and `message`.

Invalid structures return `422` `invalid_workflow` with `details.errors`. Publish re-validates on the server and leaves the current published version unchanged on failure.

### Dry-run preview

Preview walks the static block tree, including nested loops and branches. Sample inputs or results may be supplied. Where a `for_each` length is unknown, totals are labeled estimates. Preview is not a run, creates no `workflow_runs` row, and does not call the native agent. Dynamic work cannot be fully enumerated before agent output.

### Import and export review

Export returns versioned JSON for the current draft or a selected published version. Import shows name, schemaVersion, block counts, and validation errors before writing a draft. Malformed imports are rejected and do not publish. Import never installs Auto Plan or the documentation example unless that file is explicitly imported.

## Illustrative example

The following analogue is documentation only. It is not a shipped template, seed, reserved mode, or runtime branch. The owner configures actual prompts through the UI. Tests may recreate a similar program as temporary data.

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
Prompt: "Review the entire master plan; fix omissions and verify"
  attachment masterPlan
Prompt: "Commit final improvements if there are changes"
Prompt: "Push the approved branches"
```

For a fixture of 10 numbered test subplans, the loop dispatches 30 prompt turns. Three planning turns, two every-4 reviews at completed iterations 4 and 8, and three final turns make 38 when no extra review commit is configured. Adding a separate commit after each batch review makes 40. Discovery and conditions add zero agent turns. Native answer events are correlated interactions, not new workflow turns. The runtime does not hardcode those totals.

The JSON in masterplan sections 9.6 and 9.7, plus fixtures `valid-example.json` and `valid-expressiveness.json`, are documentation and tests only. Migrate and boot do not insert them.

Shared fixtures live under `packages/contracts/fixtures/workflows`. PHP and TypeScript validators must agree on every file listed in `index.json`.

## Editor usage

Open **Workflows**. A fresh list is empty. Create a definition, then edit name, description, declared inputs, and the ordered block tree. Insert, insert before, delete, and move use buttons. **Insert before** uses the selected block type, including nested children. Drag-and-drop is not required. After insert, delete, or move, focus returns to the affected block or the add-block control.

Required block kinds are `prompt`, `discover_files`, `set_variable`, `for_each`, `if`, and `approval`. Nested children of `for_each` and `if` use the same editor. Approval is an application gate and is labeled separately from native permission cards and native plan review.

A prompt block has a multiline template, native mode (`inherit`, `agent`, `plan`, or another advertised mode), optional model override, result variable, a list of attachment expressions, expected artifacts, acceptance, wait/retry settings, and an automatic-progression flag that stays off unless enabled. Speed and effort stay inherited when the installed runtime does not expose those overrides. Retry stays 0 unless the owner sets it. Unsupported stored mode or model values remain visible as disabled options.

`discover_files` can set root, glob, sort, saveAs, min/max, contiguous numeric indexes, a run directory, master-plan exclusion, and exclude patterns. The run view shows discovered relative paths, item count, size, and a short hash. A prompt can fail, ask, or reread the same path when a frozen attachment is missing or changed. `for_each` chooses an in-scope array variable, an item variable name, nested child blocks, a maximum item count, and export variables. Nested loops indent in the form tree. `set_variable` accepts a literal, a variable, or a bounded expression. Conditions use boolean operators, including an every-N form equivalent to `completedIterations % N == 0`. Attachment expressions can use the current item or `lastN` / `slice`. The variable picker lists built-ins, loop item fields, and discovered ref fields such as `relativePath`, `basename`, and `numericIndex`.

The composer and editor catch up through the change cursor. If the selected workflow is disabled or archived, the composer returns to native Agent. A required input stays required even when a default was prefilled and later cleared.

The builder shows a contextual variable picker of in-scope names and file-ref paths, inline errors on the offending block, and a draft summary. Attachment configuration uses root-qualified refs or expressions. An unsupported stored native mode stays visible and is reported as an error.

Save draft and Publish call `PATCH` with `expectedRevision`. A stale save shows a conflict instead of overwriting. Each publish creates an immutable version. Version history opens a read-only block view of the published program. The draft summary shows block count, input count, and whether publish is currently allowed. Duplicate creates a new definition id. Disable hides a definition from the composer. Archive hides an unused definition from the default list. Hard delete is available only before the first publish. Export can download the current draft or a selected published version. Import requires an explicit review before a draft is written.

The dry-run panel validates through `POST /workflows/validate` and shows the nested static sequence. Sample inputs and sample results may be entered. Unknown loop totals are labeled estimates or unknown. Preview does not start execution and does not invent a progress percentage. Export downloads the current draft or a selected published version.

Conversation shows the current block, completed and waiting prompt counts, future known prompts, mode, model, errors, and any queued manual follow-up. The serial sequence lists completed, active, queued, waiting-for-dynamic-expansion, and skipped branches, with a 1-based loop index. After discovery, later known work is projected from the frozen list. Long sequences and queues paginate, and the next-page control stops at the last page. Conversation keeps the current scroll position while new final messages arrive, unless the owner is already at the bottom. The owner can copy a prompt or result, open a bounded plan preview with the frozen file contents, and navigate to the associated run. Skipped branches show `branch_not_taken`. Pause-and-insert sends one manual prompt at a paused safe boundary and keeps the remaining reserved workflow turns in order. Queue lists generated waiting blocks that are not yet materialized, and distinguishes them from a queued manual follow-up. Pause waits until the in-flight native turn finishes. Resume continues from the durable cursor. Cancel unsent prompts leaves an in-flight turn running, records its later outcome, and does not send later prompts. Cancel of the active turn requests native cancel and waits for that outcome. A failed run leaves the session failed. Application approvals appear in Conversation and Inbox. A changed or missing frozen attachment with ask policy waits for **Fail run** and does not substitute another file. Workflow run history lists runs without rewriting historical versions.

The composer lists genuine native modes and enabled published workflows. Selection values stay distinct: `native:agent` versus `workflow:<definitionId>:<version>`, even if labels collide. Selecting a workflow opens the declared inputs and defaults. Start pins the published version, stores the original user message once, and creates one durable run. Known serial prompt blocks are persisted as queued block runs, then resolved one at a time before dispatch. Each generated prompt appears as a distinct ordered message labeled with the block identity, resolved text, effective model, effective native mode, and any resolved attachment refs. Manual follow-ups receive sequence numbers after that reserved workflow segment. Timeout and retry settings are stored on the materialized job. Native waits stay indefinite, and an uncertain or failed turn is not retried automatically. `discover_files` is a durable worker command. The worker enumerates the approved root, applies the bounded glob, natural numeric order, min/max/contiguity, run directory, and master-plan exclusion, then returns frozen structured refs. PHP stores those refs on the block run and `saveAs` variable. Discovery does not increment the agent turn count. A later prompt attaches the frozen ref after the worker rechecks scope, format, ownership, hash, and size. Missing, stale, changed, symlink, or wrong-root files fail visibly. A prompt can set `attachmentChangePolicy` to `ask`, which waits for the owner, or `reread`, which refreshes the same path and records the revision. Neither policy substitutes another file.

PHP executes nested `for_each` and `if` on persisted frames. A loop snapshots its items array at entry. Later mutations of the source variable do not change the in-flight list. Child prompts are generated only when reached, one at a time, with a stable traversal key of run id, block id, and frame path. `if` evaluates once, persists the branch decision, and records skipped blocks. `exportVars` copies chosen loop variables to the parent frame. Non-prompt blocks do not increment the agent turn count. Default caps are 200 generated prompt turns, 200 loop items, nesting depth 8, and 2000 run transitions. Discovery commands do not consume the generated-turn cap. Hitting a cap, an unknown variable, an invalid type, modulo zero, or a failed materialization pauses the run visibly. Resume accepts an optional authorized cap adjustment for `maxGeneratedTurns`, `maxLoopItems`, `maxLoopDepth`, and `maxRunTransitions`. Native send continues to work. Native transport still attaches one file, so a last-N list of more than one ref pauses with `attachment_unsupported`.
