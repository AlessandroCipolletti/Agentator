# Workflow builder

Workflows are user-created, database-backed programs of sequential blocks. There are zero preinstalled custom workflow definitions. Auto Plan is not a built-in workflow, seed record, reserved mode, hardcoded prompt chain, or special execution path. The owner will create Auto Plan through the generic builder after the editor exists. Tests may create temporary definitions. Production starts empty.

Step 15 stores and validates definitions. Step 16 adds the Workflows editor and composer custom modes. Definitions are still not executed. `POST /workflows/validate` and dry-run preview are Step 17. The interpreter is Step 18.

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

Loop bodies also see `itemVar`, `iterationIndex`, `totalIterations`, `completedIterations`, and `currentItem`.

### Templates

Templates interpolate `{{userPrompt}}` or `{{step.relativePath}}`. Unknown paths are invalid. User text is not recursively interpolated.

### Expressions

Typed AST objects use `literal`, `var`, or `op`. Supported operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `add`, `sub`, `mul`, `div`, `mod`, `length`, `slice`, `lastN`, `present`. Every-N checks use `mod`. There is no eval, import, shell, or SQL.

### Block kinds

| Kind | Stored fields |
|---|---|
| `prompt` | `label`, `template`, `nativeMode` (`inherit`, `agent`, `plan`, or another advertised mode id), optional `model`/`speed`/`effort`, `attachments` as one expression or a list, `includeUserAttachments`, `saveResultAs`, `resultType`, `expectedArtifacts`, `acceptanceRequired`, `timeoutMs`, `retryPolicy`, `waitForUser`, `requirePlanReview`, `requireApprovalBeforeNext`, `autoProgress`. Credential and project scope cannot be changed. `autoProgress` is stored only; it does not approve native requests. |
| `discover_files` | `root`, `glob`, `sort` (`natural`, `name`, `numeric`), `saveAs`, `minItems`, `maxItems`, `requireContiguousIndex` |
| `set_variable` | `name`, `value` expression |
| `for_each` | `items` ref, `itemVar`, child `blocks`, optional `maxItems`, optional `exportVars` that survive loop exit |
| `if` | `condition`, `then`, optional `else` |
| `approval` | optional `template`, `saveAs`, `decisions` |

Unknown fields are rejected, including `eval`, shell, SQL, and import keys. Input defaults must match the declared type.

Native mode ids are not workflow definition ids. Persistence does not reserve `agent` or `plan` as built-in workflows.

## Persistence

`workflow_definitions` stores name, description, current version, enabled/archive flags, draft JSON, and revision.

`workflow_versions` stores immutable published program JSON, unique on `(definition_id, version)`. Foreign keys do not cascade-delete versions.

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

Invalid structures return `422` `invalid_workflow` with `details.errors`.

## Illustrative example

The JSON in masterplan sections 9.6 and 9.7, plus fixtures `valid-example.json` and `valid-expressiveness.json`, are documentation and tests only. Migrate and boot do not insert them.

Shared fixtures live under `packages/contracts/fixtures/workflows`. PHP and TypeScript validators must agree on every file listed in `index.json`.

## Editor usage

Open **Workflows**. A fresh list is empty. Create a definition, then edit name, description, declared inputs, and the ordered block tree. Insert, insert before, delete, and move use buttons. Drag-and-drop is not required. After insert, delete, or move, focus returns to the affected block or the add-block control.

Required block kinds are `prompt`, `discover_files`, `set_variable`, `for_each`, `if`, and `approval`. Nested children of `for_each` and `if` use the same editor. Approval is an application gate and is labeled separately from native permission cards and native plan review.

A prompt block has a multiline template, native mode (`inherit`, `agent`, `plan`, or another advertised mode), optional model override, result variable, a list of attachment expressions, expected artifacts, acceptance, wait/retry settings, and an automatic-progression flag that stays off unless enabled. Speed and effort stay inherited when the installed runtime does not expose those overrides. Retry stays 0 unless the owner sets it. Unsupported stored mode or model values remain visible as disabled options.

`discover_files` can require contiguous numeric indexes. `for_each` can set a maximum item count and export variables. `set_variable` accepts a literal, a variable, or a bounded expression. Conditions can use comparison, `and`/`or`, `mod`, `present`, and `length`.

The composer and editor catch up through the change cursor. If the selected workflow is disabled or archived, the composer returns to native Agent. A required input stays required even when a default was prefilled and later cleared.

Save draft and Publish call `PATCH` with `expectedRevision`. A stale save shows a conflict instead of overwriting. Each publish creates an immutable version. Version history opens a read-only copy. Duplicate creates a new definition id. Disable hides a definition from the composer. Archive hides an unused definition from the default list. Hard delete is available only before the first publish.

The composer lists genuine native modes and enabled published workflows. Selection values stay distinct: `native:agent` versus `workflow:<definitionId>:<version>`, even if labels collide. Selecting a workflow opens the declared inputs and defaults. Start stays disabled. The page states that execution is unavailable until the interpreter exists. Native send continues to work. No run is created and no progress is simulated.
