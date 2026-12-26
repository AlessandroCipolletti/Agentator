# Workflow builder

Workflows are user-created, database-backed programs of sequential blocks. There are zero preinstalled custom workflow definitions. Auto Plan is not a built-in workflow, seed record, reserved mode, hardcoded prompt chain, or special execution path. The owner will create Auto Plan through the generic builder after the editor exists. Tests may create temporary definitions. Production starts empty.

Step 15 stores and validates definitions. It does not execute them. The editor UI is Step 16. `POST /workflows/validate` and dry-run preview are Step 17. The interpreter is Step 18.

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
