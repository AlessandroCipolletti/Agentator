import { useEffect, useState } from "react";
import type { CapabilityCatalogue, WorkflowIssue } from "@agentator/contracts";
import {
  allocateBlockId,
  asBlocks,
  defaultBlock,
  deleteBlock,
  insertBlock,
  issuesForBlock,
  moveBlock,
  supportedBlockTypes,
  updateBlock,
  arrayVariablesAt,
  variablesAt,
  type BlockPath,
  type BranchKey,
  type WorkflowBlock,
} from "./tree";

function nestedListPath(containerPath: BlockPath, branch: BranchKey): BlockPath {
  if (containerPath.length === 0) return [];
  const last = containerPath[containerPath.length - 1];
  return [...containerPath.slice(0, -1), { key: branch, index: last?.index ?? 0 }];
}

type ExprValue = Record<string, unknown>;

function asExpr(value: unknown): ExprValue {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as ExprValue;
  return { literal: "" };
}

function numericOperand(value: ExprValue): ExprValue {
  if (typeof value.literal === "string") {
    const parsed = parseLiteral(value.literal);
    if (typeof parsed === "number") return { literal: parsed };
  }
  return value;
}

function parseLiteral(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
  if ((raw.startsWith("[") && raw.endsWith("]")) || (raw.startsWith("{") && raw.endsWith("}"))) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function literalText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return JSON.stringify(value ?? "");
}

function everyNValue(condition: unknown): string {
  const expr = asExpr(condition);
  if (expr.op !== "eq") return "";
  const left = asExpr(expr.left);
  const right = asExpr(expr.right);
  if (left.op !== "mod" || asExpr(left.left).var !== "completedIterations") return "";
  const n = asExpr(left.right).literal;
  if (right.literal !== 0 && right.literal !== "0") return "";
  return typeof n === "number" || typeof n === "string" ? String(n) : "";
}

function exprMode(expr: ExprValue): "literal" | "var" | "expr" {
  if (typeof expr.var === "string") return "var";
  if (typeof expr.op === "string") return "expr";
  return "literal";
}

function OperandField({
  label,
  value,
  variables,
  onChange,
}: {
  label: string;
  value: unknown;
  variables: string[];
  onChange: (next: ExprValue) => void;
}) {
  const expr = asExpr(value);
  const mode = typeof expr.var === "string" ? "var" : "literal";
  return (
    <fieldset className="workflow-fieldset">
      <legend>{label}</legend>
      <label>
        Value source
        <select
          value={mode}
          onChange={(event) => {
            onChange(event.target.value === "var" ? { var: variables[0] ?? "userPrompt" } : { literal: "" });
          }}
        >
          <option value="literal">Literal</option>
          <option value="var">Variable</option>
        </select>
      </label>
      {mode === "var" ? (
        <label>
          Variable
          <select value={typeof expr.var === "string" ? expr.var : ""} onChange={(event) => onChange({ var: event.target.value })}>
            {variables.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label>
          Literal
          <input
            value={literalText(expr.literal)}
            onChange={(event) => onChange({ literal: parseLiteral(event.target.value) })}
          />
        </label>
      )}
    </fieldset>
  );
}

function ExprField({
  label,
  value,
  variables,
  onChange,
}: {
  label: string;
  value: unknown;
  variables: string[];
  onChange: (next: ExprValue) => void;
}) {
  const expr = asExpr(value);
  const mode = exprMode(expr);
  const op = typeof expr.op === "string" ? expr.op : "add";
  const left = asExpr(expr.left ?? expr.value ?? expr.array ?? { var: variables[0] ?? "userPrompt" });
  const right = asExpr(expr.right ?? expr.n ?? expr.start ?? { literal: 1 });
  return (
    <fieldset className="workflow-fieldset">
      <legend>{label}</legend>
      <label>
        Value source
        <select
          value={mode}
          onChange={(event) => {
            const next = event.target.value;
            if (next === "var") onChange({ var: variables[0] ?? "userPrompt" });
            else if (next === "expr") onChange({ op: "add", left, right });
            else onChange({ literal: "" });
          }}
        >
          <option value="literal">Literal</option>
          <option value="var">Variable</option>
          <option value="expr">Bounded expression</option>
        </select>
      </label>
      {mode === "var" ? (
        <label>
          Variable
          <select value={typeof expr.var === "string" ? expr.var : ""} onChange={(event) => onChange({ var: event.target.value })}>
            {variables.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {mode === "literal" ? (
        <label>
          Literal
          <input
            value={literalText(expr.literal)}
            onChange={(event) => onChange({ literal: parseLiteral(event.target.value) })}
          />
        </label>
      ) : null}
      {mode === "expr" ? (
        <>
          <label>
            Operator
            <select
              value={op}
              onChange={(event) => {
                const nextOp = event.target.value;
                if (nextOp === "length" || nextOp === "present") onChange({ op: nextOp, value: left });
                else if (nextOp === "not") onChange({ op: "not", arg: left });
                else if (nextOp === "lastN") onChange({ op: "lastN", array: left, n: numericOperand(right) });
                else if (nextOp === "slice") onChange({ op: "slice", array: left, start: numericOperand(right), end: numericOperand(asExpr(expr.end ?? { literal: 1 })) });
                else onChange({ op: nextOp, left, right });
              }}
            >
              {["add", "sub", "mul", "div", "mod", "length", "present", "not", "eq", "ne", "gt", "gte", "lt", "lte", "lastN", "slice"].map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <OperandField
            label={op === "length" || op === "present" || op === "not" ? "Value" : op === "lastN" || op === "slice" ? "Array" : "Left value"}
            value={left}
            variables={variables}
            onChange={(next) => {
              if (op === "length" || op === "present") onChange({ op, value: next });
              else if (op === "not") onChange({ op: "not", arg: next });
              else if (op === "lastN") onChange({ op: "lastN", array: next, n: right });
              else if (op === "slice") onChange({ op: "slice", array: next, start: right, end: asExpr(expr.end ?? { literal: 1 }) });
              else onChange({ op, left: next, right });
            }}
          />
          {op !== "length" && op !== "present" && op !== "not" ? (
            <OperandField
              label={op === "lastN" ? "Count" : op === "slice" ? "Start" : "Right value"}
              value={right}
              variables={variables}
              onChange={(next) => {
                if (op === "lastN") onChange({ op: "lastN", array: left, n: next });
                else if (op === "slice") onChange({ op: "slice", array: left, start: next, end: asExpr(expr.end ?? { literal: 1 }) });
                else onChange({ op, left, right: next });
              }}
            />
          ) : null}
          {op === "slice" ? (
            <OperandField
              label="End"
              value={asExpr(expr.end ?? { literal: 1 })}
              variables={variables}
              onChange={(next) => onChange({ op: "slice", array: left, start: right, end: next })}
            />
          ) : null}
        </>
      ) : null}
    </fieldset>
  );
}

function ConditionField({
  value,
  variables,
  onChange,
}: {
  value: unknown;
  variables: string[];
  onChange: (next: ExprValue) => void;
}) {
  const expr = asExpr(value);
  const op = typeof expr.op === "string" ? expr.op : "present";
  const left = asExpr(expr.left ?? expr.value ?? (Array.isArray(expr.args) ? expr.args[0] : undefined) ?? { var: variables[0] ?? "userPrompt" });
  const right = asExpr(expr.right ?? (Array.isArray(expr.args) ? expr.args[1] : undefined) ?? { literal: "" });
  return (
    <fieldset className="workflow-fieldset">
      <legend>Condition</legend>
      <p>Conditions must be boolean. Nest modulo or length inside a comparison when needed.</p>
      <label>
        Every N completed iterations
        <input
          type="number"
          min={1}
          value={everyNValue(value)}
          onChange={(event) => {
            const n = Number(event.target.value);
            if (!Number.isInteger(n) || n < 1) return;
            onChange({
              op: "eq",
              left: { op: "mod", left: { var: "completedIterations" }, right: { literal: n } },
              right: { literal: 0 },
            });
          }}
        />
      </label>
      <p>Every-N writes completedIterations % N == 0. Place this check after the successful blocks of the current item.</p>
      <label>
        Operator
        <select
          value={["present", "eq", "ne", "gt", "gte", "lt", "lte", "and", "or", "not"].includes(op) ? op : "present"}
          onChange={(event) => {
            const nextOp = event.target.value;
            if (nextOp === "present") {
              onChange({ op: nextOp, value: left });
              return;
            }
            if (nextOp === "not") {
              onChange({ op: "not", arg: { op: "present", value: left } });
              return;
            }
            if (nextOp === "and" || nextOp === "or") {
              onChange({ op: nextOp, args: [left, right] });
              return;
            }
            onChange({ op: nextOp, left, right });
          }}
        >
          {["present", "eq", "ne", "gt", "gte", "lt", "lte", "and", "or", "not"].map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>
      </label>
      <ExprField
        label="Left value"
        value={left}
        variables={variables}
        onChange={(next) => {
          if (op === "present") onChange({ op, value: next });
          else if (op === "not") onChange({ op: "not", arg: { op: "present", value: next } });
          else if (op === "and" || op === "or") onChange({ op, args: [next, right] });
          else onChange({ op, left: next, right });
        }}
      />
      {op !== "present" && op !== "not" ? (
        <ExprField
          label="Right value"
          value={right}
          variables={variables}
          onChange={(next) => {
            if (op === "and" || op === "or") onChange({ op, args: [left, next] });
            else onChange({ op, left, right: next });
          }}
        />
      ) : null}
    </fieldset>
  );
}

function PromptForm({
  block,
  variables,
  catalogue,
  onChange,
}: {
  block: WorkflowBlock;
  variables: string[];
  catalogue: CapabilityCatalogue | null;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const advertisedModes = catalogue?.modes.map((item) => item.id) ?? [];
  const advertisedModels = catalogue?.models.map((item) => item.id) ?? [];
  const currentMode = typeof block.nativeMode === "string" ? block.nativeMode : "inherit";
  const currentModel = typeof block.model === "string" ? block.model : "inherit";
  const modes = ["inherit", ...advertisedModes];
  const attachments = Array.isArray(block.attachments) ? block.attachments : block.attachments ? [block.attachments] : [];
  const artifacts = Array.isArray(block.expectedArtifacts) ? block.expectedArtifacts.filter((item): item is string => typeof item === "string") : [];
  const retry = block.retryPolicy && typeof block.retryPolicy === "object" ? (block.retryPolicy as { maxAttempts?: number }) : { maxAttempts: 0 };
  return (
    <div className="stack">
      <p>This prompt stays in the current session. It cannot change credential or project scope, spawn another agent, or combine later blocks into one prompt.</p>
      <label>
        Prompt template
        <textarea
          value={typeof block.template === "string" ? block.template : ""}
          onChange={(event) => onChange({ template: event.target.value })}
        />
      </label>
      <p>In-scope variables: {variables.join(", ")}</p>
      <label>
        Insert variable
        <select
          value=""
          onChange={(event) => {
            if (!event.target.value) return;
            const token = `{{${event.target.value}}}`;
            const current = typeof block.template === "string" ? block.template : "";
            onChange({ template: `${current}${token}` });
          }}
        >
          <option value="">Choose a variable</option>
          {variables.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Native mode
        <select value={currentMode} onChange={(event) => onChange({ nativeMode: event.target.value })}>
          {modes.map((mode) => (
            <option key={mode} value={mode}>
              {mode}
            </option>
          ))}
          {currentMode !== "inherit" && !advertisedModes.includes(currentMode) ? (
            <option value={currentMode} disabled>
              {currentMode} (unsupported)
            </option>
          ) : null}
        </select>
      </label>
      {currentMode !== "inherit" && advertisedModes.length > 0 && !advertisedModes.includes(currentMode) ? (
        <p className="banner banner-error" role="alert">
          Native mode {currentMode} is not currently advertised. Choose inherit or an advertised mode. The stored value is not substituted.
        </p>
      ) : null}
      <label>
        Model override
        <select
          value={currentModel}
          onChange={(event) => onChange({ model: event.target.value === "inherit" ? undefined : event.target.value })}
        >
          <option value="inherit">inherit user default</option>
          {advertisedModels.map((model) => (
            <option key={model} value={model}>
              {model}
            </option>
          ))}
          {currentModel !== "inherit" && !advertisedModels.includes(currentModel) ? (
            <option value={currentModel} disabled>
              {currentModel} (unsupported)
            </option>
          ) : null}
        </select>
      </label>
      <p>Override is explicit. Inherit keeps the session model. Speed and effort stay inherited. The installed runtime does not expose those overrides.</p>
      <label>
        Result variable
        <input
          value={typeof block.saveResultAs === "string" ? block.saveResultAs : ""}
          onChange={(event) => onChange({ saveResultAs: event.target.value === "" ? undefined : event.target.value })}
        />
      </label>
      <label>
        Result type
        <select value={block.resultType === "json" ? "json" : "text"} onChange={(event) => onChange({ resultType: event.target.value })}>
          <option value="text">text</option>
          <option value="json">json</option>
        </select>
      </label>
      <p>Use JSON only when this workflow specifically requests a structured result.</p>
      <label className="choice">
        <input
          type="checkbox"
          checked={block.includeUserAttachments === true}
          onChange={(event) => onChange({ includeUserAttachments: event.target.checked })}
        />
        Include user attachments
      </label>
      {attachments.map((attachment, index) => (
        <div key={`attachment-${index}`} className="stack">
          <ExprField
            label={`Attachment expression ${index + 1}`}
            value={attachment}
            variables={variables}
            onChange={(next) => onChange({ attachments: attachments.map((item, itemIndex) => (itemIndex === index ? next : item)) })}
          />
          <button
            type="button"
            onClick={() => onChange({ attachments: attachments.filter((_, itemIndex) => itemIndex !== index) })}
          >
            Remove attachment expression
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange({ attachments: [...attachments, { var: "userAttachments" }] })}>
        Add attachment expression
      </button>
      <p>Attachments use root-qualified variable refs, not unverified filenames.</p>
      <label>
        Expected artifacts
        <input
          value={artifacts.join(", ")}
          onChange={(event) =>
            onChange({
              expectedArtifacts: event.target.value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            })
          }
        />
      </label>
      <label>
        Plan directory
        <input
          value={typeof block.planDirectory === "string" ? block.planDirectory : ""}
          onChange={(event) => onChange({ planDirectory: event.target.value === "" ? undefined : event.target.value })}
        />
      </label>
      <label>
        Missing or changed attachment
        <select
          value={block.attachmentChangePolicy === "ask" || block.attachmentChangePolicy === "reread" ? block.attachmentChangePolicy : "fail"}
          onChange={(event) => onChange({
            attachmentChangePolicy: event.target.value === "ask" || event.target.value === "reread" ? event.target.value : "fail",
          })}
        >
          <option value="fail">fail</option>
          <option value="ask">ask</option>
          <option value="reread">reread</option>
        </select>
      </label>
      <p>Missing or changed files fail the run by default. Ask waits for the owner. Reread refreshes the same path and records the revision. Neither policy substitutes another file.</p>
      <label className="choice">
        <input
          type="checkbox"
          checked={block.acceptanceRequired === true}
          onChange={(event) => onChange({ acceptanceRequired: event.target.checked })}
        />
        Require acceptance of this prompt result
      </label>
      <label className="choice">
        <input type="checkbox" checked={block.waitForUser !== false} onChange={(event) => onChange({ waitForUser: event.target.checked })} />
        Wait for the owner when a native interaction appears
      </label>
      <label className="choice">
        <input type="checkbox" checked={block.requirePlanReview === true} onChange={(event) => onChange({ requirePlanReview: event.target.checked })} />
        Require native plan review before the next prompt
      </label>
      <label className="choice">
        <input
          type="checkbox"
          checked={block.requireApprovalBeforeNext === true}
          onChange={(event) => onChange({ requireApprovalBeforeNext: event.target.checked })}
        />
        Require application approval before the next prompt
      </label>
      <label className="choice">
        <input type="checkbox" checked={block.autoProgress === true} onChange={(event) => onChange({ autoProgress: event.target.checked })} />
        Allow automatic progression after this prompt
      </label>
      <p>Automatic progression stays off unless you enable it. Native questions and permissions still wait for the owner.</p>
      <label>
        Retry attempts
        <input
          type="number"
          min={0}
          max={5}
          value={typeof retry.maxAttempts === "number" ? retry.maxAttempts : 0}
          onChange={(event) => onChange({ retryPolicy: { maxAttempts: Number(event.target.value) } })}
        />
      </label>
      <p>Retry stays 0 unless you set it. Unsafe ambiguous turns are not retried automatically.</p>
      <label>
        Timeout milliseconds
        <input
          type="number"
          min={0}
          value={typeof block.timeoutMs === "number" ? block.timeoutMs : ""}
          onChange={(event) => onChange({ timeoutMs: event.target.value === "" ? undefined : Number(event.target.value) })}
        />
      </label>
    </div>
  );
}

function focusBlock(id: string) {
  const summary = document.querySelector(`[data-block-id="${id}"] summary`);
  if (summary instanceof HTMLElement) summary.focus();
}

function listSiblings(blocks: WorkflowBlock[], path: BlockPath): WorkflowBlock[] {
  if (path.length === 0) return blocks;
  let current: unknown = blocks;
  for (let i = 0; i < path.length - 1; i += 1) {
    const step = path[i];
    if (!step || !Array.isArray(current)) return [];
    const parent = current[step.index];
    if (!parent || typeof parent !== "object") return [];
    current = (parent as Record<string, unknown>)[step.key];
  }
  return asBlocks(current);
}

function BlockCard({
  block,
  path,
  blocks,
  program,
  catalogue,
  errors,
  siblingCount,
  onBlocks,
  onFocus,
}: {
  block: WorkflowBlock;
  path: BlockPath;
  blocks: WorkflowBlock[];
  program: { inputs?: unknown; blocks?: unknown };
  catalogue: CapabilityCatalogue | null;
  errors: WorkflowIssue[];
  siblingCount: number;
  onBlocks: (next: WorkflowBlock[]) => void;
  onFocus: (id: string) => void;
}) {
  const variables = variablesAt(program, path);
  const arrayVariables = arrayVariablesAt(program, path);
  const index = path[path.length - 1]?.index ?? 0;
  const parentPath = path.slice(0, -1);
  const patch = (next: Record<string, unknown>) => onBlocks(updateBlock(blocks, path, next));
  const exportVars = Array.isArray(block.exportVars) ? block.exportVars.filter((item): item is string => typeof item === "string") : [];
  const blockErrors = issuesForBlock(errors, path) as WorkflowIssue[];
  const [insertBeforeType, setInsertBeforeType] = useState("prompt");
  return (
    <article className="workflow-block" data-block-id={block.id} style={{ marginLeft: `${Math.max(0, path.length - 1) * 16}px` }}>
      <details open>
        <summary tabIndex={0}>
          {block.type} · {typeof block.label === "string" && block.label !== "" ? block.label : block.id}
        </summary>
        <div className="stack">
          <p>Stable id: {block.id}</p>
          {blockErrors.length > 0 ? (
            <ul className="workflow-inline-error" role="alert">
              {blockErrors.map((issue) => (
                <li key={`${issue.path}:${issue.code}:${issue.message}`}>
                  {issue.path}: {issue.message}
                </li>
              ))}
            </ul>
          ) : null}
          {block.type === "approval" ? <p>Application approval gate. This is not a native permission card or native plan review.</p> : null}
          <label>
            Label
            <input value={typeof block.label === "string" ? block.label : ""} onChange={(event) => patch({ label: event.target.value })} />
          </label>
          <label>
            Description
            <input
              value={typeof block.description === "string" ? block.description : ""}
              onChange={(event) => patch({ description: event.target.value === "" ? undefined : event.target.value })}
            />
          </label>
          {block.type === "prompt" ? <PromptForm block={block} variables={variables} catalogue={catalogue} onChange={patch} /> : null}
          {block.type === "discover_files" ? (
            <>
              <label>
                Root
                <input value={typeof block.root === "string" ? block.root : "primary"} onChange={(event) => patch({ root: event.target.value })} />
              </label>
              <label>
                Glob
                <input value={typeof block.glob === "string" ? block.glob : ""} onChange={(event) => patch({ glob: event.target.value })} />
              </label>
              <label>
                Sort
                <select value={typeof block.sort === "string" ? block.sort : "natural"} onChange={(event) => patch({ sort: event.target.value })}>
                  <option value="natural">natural</option>
                  <option value="name">name</option>
                  <option value="numeric">numeric</option>
                </select>
              </label>
              <label>
                Save as
                <input value={typeof block.saveAs === "string" ? block.saveAs : ""} onChange={(event) => patch({ saveAs: event.target.value })} />
              </label>
              <label>
                Minimum items
                <input type="number" value={typeof block.minItems === "number" ? block.minItems : 0} onChange={(event) => patch({ minItems: Number(event.target.value) })} />
              </label>
              <label>
                Maximum items
                <input
                  type="number"
                  value={typeof block.maxItems === "number" ? block.maxItems : ""}
                  onChange={(event) => patch({ maxItems: event.target.value === "" ? undefined : Number(event.target.value) })}
                />
              </label>
              <label className="choice">
                <input
                  type="checkbox"
                  checked={block.requireContiguousIndex === true}
                  onChange={(event) => patch({ requireContiguousIndex: event.target.checked })}
                />
                Require contiguous numeric indexes
              </label>
              <label>
                Run directory
                <input
                  value={typeof block.runDirectory === "string" ? block.runDirectory : ""}
                  onChange={(event) => patch({ runDirectory: event.target.value === "" ? undefined : event.target.value })}
                />
              </label>
              <label>
                Master plan basename
                <input
                  value={typeof block.masterBasename === "string" ? block.masterBasename : ""}
                  onChange={(event) => patch({ masterBasename: event.target.value === "" ? undefined : event.target.value })}
                />
              </label>
              <label>
                Exclude patterns
                <input
                  value={Array.isArray(block.exclude) ? block.exclude.filter((item): item is string => typeof item === "string").join(", ") : ""}
                  onChange={(event) =>
                    patch({
                      exclude: event.target.value
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
              <p>Discovery stays inside the approved root. Unbounded globs such as * are rejected.</p>
            </>
          ) : null}
          {block.type === "set_variable" ? (
            <>
              <label>
                Variable name
                <input value={typeof block.name === "string" ? block.name : ""} onChange={(event) => patch({ name: event.target.value })} />
              </label>
              <ExprField label="Value" value={block.value} variables={variables} onChange={(next) => patch({ value: next })} />
            </>
          ) : null}
          {block.type === "for_each" ? (
            <>
              <label>
                Items
                <select
                  value={block.items && typeof block.items === "object" && typeof (block.items as { var?: unknown }).var === "string" ? (block.items as { var: string }).var : ""}
                  onChange={(event) => patch({ items: { var: event.target.value } })}
                >
                  <option value="">Choose an array variable</option>
                  {arrayVariables.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <p>Loop items must be an in-scope array variable, such as a discovered file list.</p>
              <label>
                Item variable
                <input value={typeof block.itemVar === "string" ? block.itemVar : ""} onChange={(event) => patch({ itemVar: event.target.value })} />
              </label>
              <label>
                Maximum items
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={typeof block.maxItems === "number" ? block.maxItems : ""}
                  onChange={(event) => patch({ maxItems: event.target.value === "" ? undefined : Number(event.target.value) })}
                />
              </label>
              <label>
                Export variables
                <input
                  value={exportVars.join(", ")}
                  onChange={(event) =>
                    patch({
                      exportVars: event.target.value
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
            </>
          ) : null}
          {block.type === "if" ? <ConditionField value={block.condition} variables={variables} onChange={(next) => patch({ condition: next })} /> : null}
          {block.type === "approval" ? (
            <>
              <label>
                Explanation template
                <textarea value={typeof block.template === "string" ? block.template : ""} onChange={(event) => patch({ template: event.target.value })} />
              </label>
              <label>
                Response variable
                <input value={typeof block.saveAs === "string" ? block.saveAs : ""} onChange={(event) => patch({ saveAs: event.target.value })} />
              </label>
              <label>
                Allowed decisions
                <input
                  value={Array.isArray(block.decisions) ? block.decisions.join(", ") : "approved, rejected"}
                  onChange={(event) =>
                    patch({
                      decisions: event.target.value
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>
            </>
          ) : null}
          <div className="row">
            <label>
              Insert before type
              <select value={insertBeforeType} onChange={(event) => setInsertBeforeType(event.target.value)}>
                {supportedBlockTypes().map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => {
                const id = allocateBlockId(blocks, insertBeforeType);
                onBlocks(insertBlock(blocks, parentPath, index, defaultBlock(insertBeforeType, id)));
                onFocus(id);
              }}
            >
              Insert before
            </button>
            <button
              type="button"
              onClick={() => {
                onBlocks(moveBlock(blocks, path, -1));
                onFocus(block.id);
              }}
              disabled={index === 0}
            >
              Move up
            </button>
            <button
              type="button"
              onClick={() => {
                onBlocks(moveBlock(blocks, path, 1));
                onFocus(block.id);
              }}
              disabled={index >= siblingCount - 1}
            >
              Move down
            </button>
            <button
              type="button"
              onClick={() => {
                const siblings = listSiblings(blocks, path);
                const next = siblings[index + 1] ?? siblings[index - 1];
                onBlocks(deleteBlock(blocks, path));
                if (next) onFocus(next.id);
                else onFocus("");
              }}
            >
              Delete block
            </button>
          </div>
            <InsertControls
            blocks={blocks}
            containerPath={path}
            branch="blocks"
            hidden={block.type !== "for_each"}
            onBlocks={onBlocks}
            onFocus={onFocus}
            label="Insert child in loop"
          />
          <InsertControls blocks={blocks} containerPath={path} branch="then" hidden={block.type !== "if"} onBlocks={onBlocks} onFocus={onFocus} label="Insert then block" />
          <InsertControls blocks={blocks} containerPath={path} branch="else" hidden={block.type !== "if"} onBlocks={onBlocks} onFocus={onFocus} label="Insert else block" />
          {block.type === "for_each" ? (
            <BlockList
              blocks={asBlocks(block.blocks)}
              rootBlocks={blocks}
              parentPath={nestedListPath(path, "blocks")}
              branch="blocks"
              program={program}
              catalogue={catalogue}
              errors={errors}
              onBlocks={onBlocks}
              onFocus={onFocus}
            />
          ) : null}
          {block.type === "if" ? (
            <>
              <h3>Then</h3>
              <BlockList
                blocks={asBlocks(block.then)}
                rootBlocks={blocks}
                parentPath={nestedListPath(path, "then")}
                branch="then"
                program={program}
                catalogue={catalogue}
                errors={errors}
                onBlocks={onBlocks}
                onFocus={onFocus}
              />
              <h3>Else</h3>
              <BlockList
                blocks={asBlocks(block.else)}
                rootBlocks={blocks}
                parentPath={nestedListPath(path, "else")}
                branch="else"
                program={program}
                catalogue={catalogue}
                errors={errors}
                onBlocks={onBlocks}
                onFocus={onFocus}
              />
            </>
          ) : null}
        </div>
      </details>
    </article>
  );
}

function InsertControls({
  blocks,
  containerPath,
  branch,
  hidden,
  onBlocks,
  onFocus,
  label,
}: {
  blocks: WorkflowBlock[];
  containerPath: BlockPath;
  branch: BranchKey;
  hidden?: boolean;
  onBlocks: (next: WorkflowBlock[]) => void;
  onFocus: (id: string) => void;
  label: string;
}) {
  const [type, setType] = useState("prompt");
  if (hidden) return null;
  return (
    <div className="row">
      <label>
        {label}
        <select value={type} onChange={(event) => setType(event.target.value)}>
          {supportedBlockTypes().map((item) => (
            <option key={item} value={item}>
              {item}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        onClick={() => {
          const id = allocateBlockId(blocks, type);
          onBlocks(insertBlock(blocks, nestedListPath(containerPath, branch), Number.MAX_SAFE_INTEGER, defaultBlock(type, id)));
          onFocus(id);
        }}
      >
        Insert
      </button>
    </div>
  );
}

function BlockList({
  blocks,
  rootBlocks,
  parentPath,
  branch,
  program,
  catalogue,
  errors,
  onBlocks,
  onFocus,
}: {
  blocks: WorkflowBlock[];
  rootBlocks: WorkflowBlock[];
  parentPath: BlockPath;
  branch: BranchKey;
  program: { inputs?: unknown; blocks?: unknown };
  catalogue: CapabilityCatalogue | null;
  errors: WorkflowIssue[];
  onBlocks: (next: WorkflowBlock[]) => void;
  onFocus: (id: string) => void;
}) {
  return (
    <div className="workflow-list">
      {blocks.map((block, index) => (
        <BlockCard
          key={block.id}
          block={block}
          path={[...parentPath, { key: branch, index }]}
          blocks={rootBlocks}
          program={program}
          catalogue={catalogue}
          errors={errors}
          siblingCount={blocks.length}
          onBlocks={onBlocks}
          onFocus={onFocus}
        />
      ))}
    </div>
  );
}

export function BlockEditor({
  blocks,
  program,
  catalogue,
  errors = [],
  onBlocks,
  readOnly = false,
}: {
  blocks: WorkflowBlock[];
  program: { inputs?: unknown; blocks?: unknown };
  catalogue: CapabilityCatalogue | null;
  errors?: WorkflowIssue[];
  onBlocks: (next: WorkflowBlock[]) => void;
  readOnly?: boolean;
}) {
  const [focusId, setFocusId] = useState<string | null>(null);
  useEffect(() => {
    if (readOnly || focusId === null) return;
    if (focusId === "") {
      const add = document.querySelector(".workflow-editor select");
      if (add instanceof HTMLElement) add.focus();
    } else {
      focusBlock(focusId);
    }
    setFocusId(null);
  }, [blocks, focusId, readOnly]);
  return (
    <fieldset className="workflow-editor workflow-fieldset" disabled={readOnly}>
      <legend>{readOnly ? "Read-only blocks" : "Blocks"}</legend>
      {readOnly ? <p>This published version cannot be edited.</p> : <p>Insert, delete, and move with buttons. Drag-and-drop is not required.</p>}
      {readOnly ? null : <InsertControls blocks={blocks} containerPath={[]} branch="blocks" onBlocks={onBlocks} onFocus={setFocusId} label="Add block" />}
      <BlockList blocks={blocks} rootBlocks={blocks} parentPath={[]} branch="blocks" program={program} catalogue={catalogue} errors={errors} onBlocks={onBlocks} onFocus={setFocusId} />
    </fieldset>
  );
}
