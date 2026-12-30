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

function modelRecord(catalogue: CapabilityCatalogue | null, modelId: string) {
  return catalogue?.models.find((item) => item.id === modelId) ?? null;
}

function modelLabel(id: string): string {
  if (id === "composer-2.5") return "Composer 2.5";
  if (id === "grok-4.7") return "Grok 4.7";
  if (id === "grok-4.6") return "Grok 4.6";
  return id;
}

function effortLabel(id: string): string {
  if (id === "xhigh") return "Extra high";
  if (id === "high") return "High";
  if (id === "medium") return "Medium";
  if (id === "low") return "Low";
  return id;
}

const FALLBACK_MODELS = ["grok-4.7", "grok-4.6", "composer-2.5"];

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
  const advertisedModes = catalogue?.modes.map((item) => item.id) ?? ["agent", "plan"];
  const advertisedModels = catalogue?.models?.length ? catalogue.models.map((item) => item.id) : FALLBACK_MODELS;
  const currentMode = block.nativeMode === "plan" ? "plan" : "agent";
  const currentModel = typeof block.model === "string" && block.model !== "" && block.model !== "inherit" ? block.model : (catalogue?.defaultModel ?? advertisedModels[0] ?? "grok-4.7");
  const selectedModel = modelRecord(catalogue, currentModel);
  const speeds = selectedModel?.speeds?.length ? selectedModel.speeds : ["standard", "fast"];
  const efforts = selectedModel?.efforts ?? (currentModel === "composer-2.5" ? [] : ["low", "medium", "high", "xhigh"]);
  const speedExposed = catalogue?.speedExposed ?? true;
  const effortExposed = catalogue?.effortExposed ?? true;
  const currentSpeed = typeof block.speed === "string" && block.speed !== "" && block.speed !== "inherit" ? block.speed : (catalogue?.defaultSpeed ?? "standard");
  const currentEffort = typeof block.effort === "string" && block.effort !== "" && block.effort !== "inherit" ? block.effort : "";
  const attachments = Array.isArray(block.attachments) ? block.attachments : block.attachments ? [block.attachments] : [];
  return (
    <div className="stack workflow-prompt-form">
      <label>
        Mode
        <select value={currentMode} onChange={(event) => onChange({ nativeMode: event.target.value === "plan" ? "plan" : "agent" })}>
          {advertisedModes.map((mode) => (
            <option key={mode} value={mode}>
              {mode === "plan" ? "Plan" : "Agent"}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model
        <select
          value={currentModel}
          onChange={(event) => {
            const nextModel = event.target.value;
            const next = modelRecord(catalogue, nextModel);
            onChange({
              model: nextModel,
              speed: next?.speeds?.includes(currentSpeed) ? currentSpeed : (next?.speeds?.[0] ?? "standard"),
              effort: next?.efforts?.includes(currentEffort) ? currentEffort : undefined,
            });
          }}
        >
          {advertisedModels.map((model) => (
            <option key={model} value={model}>
              {modelLabel(model)}
            </option>
          ))}
          {currentModel && !advertisedModels.includes(currentModel) ? (
            <option value={currentModel} disabled>
              {modelLabel(currentModel)}
            </option>
          ) : null}
        </select>
      </label>
      {speedExposed ? (
        <label>
          Speed
          <select value={speeds.includes(currentSpeed) ? currentSpeed : speeds[0]} onChange={(event) => onChange({ speed: event.target.value })}>
            {speeds.map((speed) => (
              <option key={speed} value={speed}>
                {speed === "fast" ? "Fast" : "Standard"}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {effortExposed && efforts.length > 0 ? (
        <label>
          Effort
          <select
            value={efforts.includes(currentEffort) ? currentEffort : ""}
            onChange={(event) => onChange({ effort: event.target.value === "" ? undefined : event.target.value })}
          >
            <option value="">Default</option>
            {efforts.map((effort) => (
              <option key={effort} value={effort}>
                {effortLabel(effort)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label>
        Prompt
        <textarea
          value={typeof block.template === "string" ? block.template : ""}
          maxLength={16000}
          onChange={(event) => onChange({ template: event.target.value })}
        />
      </label>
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
            label={`Attachment ${index + 1}`}
            value={attachment}
            variables={variables}
            onChange={(next) => onChange({ attachments: attachments.map((item, itemIndex) => (itemIndex === index ? next : item)) })}
          />
          <button
            type="button"
            onClick={() => onChange({ attachments: attachments.filter((_, itemIndex) => itemIndex !== index) })}
          >
            Remove attachment
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange({ attachments: [...attachments, { var: "userAttachments" }] })}>
        Add attachment
      </button>
    </div>
  );
}

export { BlockEditor } from "./BuilderCanvas";
