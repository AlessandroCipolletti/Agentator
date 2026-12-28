import type { CapabilityCatalogue } from "@agentator/contracts";
import type { WorkflowBlock } from "./tree";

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

export function ExprField({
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

export function ConditionField({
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

export function PromptForm({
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
        Native agent mode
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
          <option value="inherit">Inherit session model</option>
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
        Prompt template
        <textarea
          value={typeof block.template === "string" ? block.template : ""}
          maxLength={16000}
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
        On failure
        <select
          value={typeof retry.maxAttempts === "number" && retry.maxAttempts > 0 ? "retry" : "fail"}
          onChange={(event) => onChange({ retryPolicy: { maxAttempts: event.target.value === "retry" ? Math.max(1, retry.maxAttempts ?? 1) : 0 } })}
        >
          <option value="fail">Fail the step</option>
          <option value="retry">Retry the step</option>
        </select>
      </label>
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
      <label className="choice">
        <input type="checkbox" checked={block.waitForUser !== false} onChange={(event) => onChange({ waitForUser: event.target.checked })} />
        Wait for prompt completion
      </label>
      <p>Wait for the owner when a native interaction appears.</p>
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

export { BlockEditor } from "./BuilderCanvas";
