export const WORKFLOW_SCHEMA_VERSION = 1;
export const WORKFLOW_MAX_JSON_BYTES = 48000;
export const WORKFLOW_MAX_BLOCKS = 200;
export const WORKFLOW_MAX_NESTING = 8;
export const WORKFLOW_MAX_EXPR_DEPTH = 8;
export const WORKFLOW_MAX_TEMPLATE = 16000;
export const WORKFLOW_MAX_INPUTS = 32;
export const WORKFLOW_MAX_NAME = 191;
export const WORKFLOW_MAX_DESCRIPTION = 1000;
export const WORKFLOW_MAX_LABEL = 191;
export const WORKFLOW_MAX_ATTACHMENTS = 16;

export const WORKFLOW_BUILTINS = [
  "userPrompt",
  "userAttachments",
  "runId",
  "sessionId",
  "projectId",
  "primaryRoot",
  "startedAt",
  "defaultModel",
] as const;

export const WORKFLOW_BLOCK_TYPES = [
  "prompt",
  "discover_files",
  "set_variable",
  "for_each",
  "if",
  "approval",
] as const;

export const WORKFLOW_LOOP_FIELDS = [
  "iterationIndex",
  "totalIterations",
  "completedIterations",
  "currentItem",
] as const;

export const WORKFLOW_REF_FIELDS = [
  "rootId",
  "relativePath",
  "basename",
  "contentHash",
  "size",
  "numericIndex",
] as const;

const IDENT = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MODE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = /^[A-Za-z][A-Za-z0-9_]{0,63}(?:\.[A-Za-z][A-Za-z0-9_]{0,63}){0,7}$/;
const TEMPLATE_TOKEN = /\{\{\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/g;
const FORBIDDEN_PROMPT_KEYS = [
  "credential",
  "credentialProfile",
  "projectId",
  "projectScope",
  "scope",
  "subagents",
  "fanOut",
  "combinePrompts",
  "newSession",
];
const PROGRAM_KEYS = new Set(["schemaVersion", "name", "description", "inputs", "blocks"]);
const INPUT_KEYS = new Set(["name", "type", "required", "default"]);
const BLOCK_KEYS: Record<string, Set<string>> = {
  prompt: new Set([
    "id", "type", "label", "description", "template", "nativeMode", "model", "speed", "effort",
    "attachments", "includeUserAttachments", "saveResultAs", "resultType", "expectedArtifacts",
    "acceptanceRequired", "timeoutMs", "retryPolicy", "waitForUser", "requirePlanReview",
    "requireApprovalBeforeNext", "autoProgress", "planDirectory", "attachmentChangePolicy",
  ]),
  discover_files: new Set([
    "id", "type", "label", "description", "root", "glob", "sort", "saveAs", "minItems", "maxItems",
    "requireContiguousIndex", "exclude", "runDirectory", "masterBasename",
  ]),
  set_variable: new Set(["id", "type", "label", "description", "name", "value"]),
  for_each: new Set(["id", "type", "label", "description", "items", "itemVar", "blocks", "maxItems", "exportVars"]),
  if: new Set(["id", "type", "label", "description", "condition", "then", "else"]),
  approval: new Set(["id", "type", "label", "description", "template", "saveAs", "decisions"]),
};
const RETRY_KEYS = new Set(["maxAttempts", "retryOn"]);
const COMPARE_OPS = new Set(["eq", "ne", "gt", "gte", "lt", "lte"]);
const ARITH_OPS = new Set(["add", "sub", "mul", "div", "mod"]);
const INPUT_TYPES = new Set(["string", "bool", "number", "array", "object"]);

export type WorkflowIssue = {
  path: string;
  code: string;
  message: string;
};

export type WorkflowValidation = {
  ok: boolean;
  errors: WorkflowIssue[];
};

export type WorkflowValidateOptions = {
  publish?: boolean;
  modes?: string[];
  models?: string[];
  speedExposed?: boolean;
  effortExposed?: boolean;
};

export type WorkflowPreviewStep = {
  path: string;
  id: string;
  type: string;
  label: string;
  estimate?: boolean;
  iterations?: number | null;
  note?: string;
  children?: WorkflowPreviewStep[];
};

export type WorkflowPreview = {
  name: string;
  schemaVersion: number;
  blockCount: number;
  steps: WorkflowPreviewStep[];
  promptCount: number | null;
  estimate: boolean;
  estimateLabel: string | null;
  createdRun: false;
};

type VarKind = "string" | "bool" | "number" | "array" | "object" | "ref" | "refArray" | "unknown";
type Scope = Map<string, VarKind>;

type ValidateCtx = {
  publish: boolean;
  modes: string[];
  models: string[];
  speedExposed: boolean;
  effortExposed: boolean;
};

const DEFAULT_MODES = ["agent", "plan"];
const DEFAULT_MODELS = ["grok-4.7", "grok-4.6", "composer-2.5"];

function resolveCtx(options?: WorkflowValidateOptions): ValidateCtx {
  return {
    publish: options?.publish === true,
    modes: options?.modes && options.modes.length > 0 ? options.modes : DEFAULT_MODES,
    models: options?.models && options.models.length > 0 ? options.models : DEFAULT_MODELS,
    speedExposed: options?.speedExposed !== false,
    effortExposed: options?.effortExposed !== false,
  };
}

function issue(path: string, code: string, message: string): WorkflowIssue {
  return { path, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function encodedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function isBuiltin(name: string): boolean {
  return (WORKFLOW_BUILTINS as readonly string[]).includes(name);
}

function rootName(path: string): string {
  return path.split(".")[0] ?? path;
}

function builtinScope(): Scope {
  return new Map<string, VarKind>([
    ["userPrompt", "string"],
    ["userAttachments", "refArray"],
    ["runId", "string"],
    ["sessionId", "string"],
    ["projectId", "string"],
    ["primaryRoot", "string"],
    ["startedAt", "string"],
    ["defaultModel", "string"],
  ]);
}

function inputKind(type: unknown): VarKind {
  if (type === "string" || type === "bool" || type === "number" || type === "array" || type === "object") return type;
  return "unknown";
}

function checkPath(path: string, scope: Scope, at: string, errors: WorkflowIssue[]): void {
  if (!PATH.test(path)) {
    errors.push(issue(at, "invalid_path", "Variable path is invalid"));
    return;
  }
  const parts = path.split(".");
  const root = parts[0] ?? path;
  const kind = scope.get(root);
  if (!kind) {
    errors.push(issue(at, "unknown_variable", `Unknown variable ${root}`));
    return;
  }
  if (parts.length === 1) return;
  if (kind === "ref") {
    if (parts.length !== 2 || !(WORKFLOW_REF_FIELDS as readonly string[]).includes(parts[1] ?? "")) {
      errors.push(issue(at, "invalid_path", `Unknown path ${path}`));
    }
    return;
  }
  if (kind === "object" || kind === "unknown") return;
  errors.push(issue(at, "invalid_path", `Path ${path} does not resolve on ${kind}`));
}

function inferLiteralKind(value: unknown): VarKind {
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  return "unknown";
}

function inferExprKind(value: unknown, scope: Scope): VarKind {
  if (!isRecord(value)) return "unknown";
  if ("literal" in value && Object.keys(value).length === 1) return inferLiteralKind(value.literal);
  if ("var" in value && Object.keys(value).length === 1 && typeof value.var === "string") {
    const parts = value.var.split(".");
    const kind = scope.get(parts[0] ?? "") ?? "unknown";
    if (parts.length === 1) return kind;
    if (kind === "ref" && (parts[1] === "size" || parts[1] === "numericIndex")) return "number";
    if (kind === "ref") return "string";
    return "unknown";
  }
  const op = typeof value.op === "string" ? value.op : "";
  if (COMPARE_OPS.has(op) || op === "and" || op === "or" || op === "not" || op === "present") return "bool";
  if (ARITH_OPS.has(op) || op === "length") return "number";
  if (op === "slice" || op === "lastN") {
    const source = inferExprKind(value.array, scope);
    return source === "refArray" ? "refArray" : "array";
  }
  return "unknown";
}

function isBooleanExpr(value: unknown, scope: Scope): boolean {
  if (!isRecord(value)) return false;
  if ("literal" in value && Object.keys(value).length === 1) return typeof value.literal === "boolean";
  if ("var" in value && Object.keys(value).length === 1 && typeof value.var === "string") {
    const kind = inferExprKind(value, scope);
    return kind === "bool" || kind === "unknown";
  }
  const op = typeof value.op === "string" ? value.op : "";
  return COMPARE_OPS.has(op) || op === "and" || op === "or" || op === "not" || op === "present";
}

function isArrayKind(kind: VarKind): boolean {
  return kind === "array" || kind === "refArray" || kind === "unknown";
}

function checkTemplate(template: unknown, scope: Scope, at: string, errors: WorkflowIssue[]): void {
  if (typeof template !== "string" || template.trim() === "") {
    errors.push(issue(at, "invalid_template", "Template is required"));
    return;
  }
  if (template.length > WORKFLOW_MAX_TEMPLATE) {
    errors.push(issue(at, "oversize", "Template exceeds the length cap"));
    return;
  }
  const leftover = template.replace(TEMPLATE_TOKEN, "");
  if (leftover.includes("{{") || leftover.includes("}}")) {
    errors.push(issue(at, "invalid_template", "Template interpolation is malformed"));
  }
  for (const match of template.matchAll(TEMPLATE_TOKEN)) {
    checkPath(match[1] ?? "", scope, at, errors);
  }
}

function checkOptionalPathTemplate(value: string, scope: Scope, at: string, errors: WorkflowIssue[]): void {
  if (!value.includes("{{")) return;
  checkTemplate(value, scope, at, errors);
}

function checkLiteral(value: unknown, at: string, errors: WorkflowIssue[], depth: number): void {
  if (depth > 4) {
    errors.push(issue(at, "oversize", "Literal nesting exceeds the cap"));
    return;
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > 1_000_000_000_000) {
      errors.push(issue(at, "invalid_literal", "Number is out of bounds"));
    }
    return;
  }
  if (typeof value === "string") {
    if (value.length > 4000) errors.push(issue(at, "oversize", "String literal exceeds the cap"));
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 100) errors.push(issue(at, "oversize", "Array literal exceeds the cap"));
    value.forEach((item, index) => checkLiteral(item, `${at}[${index}]`, errors, depth + 1));
    return;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > 32) errors.push(issue(at, "oversize", "Object literal exceeds the cap"));
    for (const key of keys) {
      if (!IDENT.test(key)) errors.push(issue(`${at}.${key}`, "invalid_literal", "Object key is invalid"));
      checkLiteral(value[key], `${at}.${key}`, errors, depth + 1);
    }
    return;
  }
  errors.push(issue(at, "invalid_literal", "Literal type is not allowed"));
}

function checkExpr(value: unknown, scope: Scope, at: string, errors: WorkflowIssue[], depth: number): void {
  if (depth > WORKFLOW_MAX_EXPR_DEPTH) {
    errors.push(issue(at, "oversize", "Expression nesting exceeds the cap"));
    return;
  }
  if (!isRecord(value)) {
    errors.push(issue(at, "invalid_expression", "Expression must be an object"));
    return;
  }
  const keys = Object.keys(value);
  if ("literal" in value && keys.length === 1) {
    checkLiteral(value.literal, at, errors, 1);
    return;
  }
  if ("var" in value && keys.length === 1) {
    if (typeof value.var !== "string") {
      errors.push(issue(at, "invalid_path", "Variable path is invalid"));
      return;
    }
    checkPath(value.var, scope, at, errors);
    return;
  }
  if (typeof value.op !== "string") {
    errors.push(issue(at, "invalid_expression", "Expression operator is required"));
    return;
  }
  const op = value.op;
  if (COMPARE_OPS.has(op) || ARITH_OPS.has(op)) {
    rejectUnknownKeys(value, new Set(["op", "left", "right"]), at, errors);
    checkExpr(value.left, scope, `${at}.left`, errors, depth + 1);
    checkExpr(value.right, scope, `${at}.right`, errors, depth + 1);
    if ((op === "div" || op === "mod") && isRecord(value.right) && value.right.literal === 0) {
      errors.push(issue(`${at}.right`, "division_by_zero", "Division or modulo by zero is not allowed"));
    }
    return;
  }
  if (op === "and" || op === "or") {
    rejectUnknownKeys(value, new Set(["op", "args"]), at, errors);
    if (!Array.isArray(value.args) || value.args.length < 1 || value.args.length > 16) {
      errors.push(issue(at, "invalid_expression", "Boolean args must contain 1 to 16 expressions"));
      return;
    }
    value.args.forEach((item, index) => checkExpr(item, scope, `${at}.args[${index}]`, errors, depth + 1));
    return;
  }
  if (op === "not") {
    rejectUnknownKeys(value, new Set(["op", "arg"]), at, errors);
    checkExpr(value.arg, scope, `${at}.arg`, errors, depth + 1);
    return;
  }
  if (op === "length" || op === "present") {
    rejectUnknownKeys(value, new Set(["op", "value"]), at, errors);
    checkExpr(value.value, scope, `${at}.value`, errors, depth + 1);
    return;
  }
  if (op === "slice") {
    rejectUnknownKeys(value, new Set(["op", "array", "start", "end"]), at, errors);
    checkExpr(value.array, scope, `${at}.array`, errors, depth + 1);
    checkExpr(value.start, scope, `${at}.start`, errors, depth + 1);
    if ("end" in value) checkExpr(value.end, scope, `${at}.end`, errors, depth + 1);
    return;
  }
  if (op === "lastN") {
    rejectUnknownKeys(value, new Set(["op", "array", "n"]), at, errors);
    checkExpr(value.array, scope, `${at}.array`, errors, depth + 1);
    checkExpr(value.n, scope, `${at}.n`, errors, depth + 1);
    return;
  }
  errors.push(issue(at, "invalid_expression", `Unknown operator ${op}`));
}

function requireIdent(value: unknown, at: string, errors: WorkflowIssue[], label: string): string | null {
  if (typeof value !== "string" || !IDENT.test(value)) {
    errors.push(issue(at, "invalid_id", `${label} is invalid`));
    return null;
  }
  return value;
}

function optionalText(value: unknown, max: number, at: string, errors: WorkflowIssue[]): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || value.length > max) {
    errors.push(issue(at, "invalid", "Text field is invalid"));
  }
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: Set<string>, at: string, errors: WorkflowIssue[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      errors.push(issue(at === "" ? key : `${at}.${key}`, "unknown_field", `Unknown field ${key}`));
    }
  }
}

function optionalBool(value: unknown, at: string, errors: WorkflowIssue[]): void {
  if (value === undefined) return;
  if (typeof value !== "boolean") errors.push(issue(at, "invalid", "Flag must be boolean"));
}

function defaultMatchesType(type: unknown, value: unknown): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "bool") return typeof value === "boolean";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isRecord(value);
  return false;
}

function checkModeOrInherit(value: unknown, at: string, errors: WorkflowIssue[], modes: string[]): void {
  if (value === undefined || value === "inherit") return;
  if (typeof value !== "string" || !MODE_ID.test(value) || UUID.test(value)) {
    errors.push(issue(at, "invalid_mode", "Native mode id is invalid"));
    return;
  }
  if (!modes.includes(value)) {
    errors.push(issue(at, "unsupported_mode", "Native mode is not currently advertised"));
  }
}

function checkModelOrInherit(value: unknown, at: string, errors: WorkflowIssue[], models: string[]): void {
  if (value === undefined || value === "inherit") return;
  if (typeof value !== "string" || value === "" || value.length > 64 || UUID.test(value)) {
    errors.push(issue(at, "invalid_mode", "Model id is invalid"));
    return;
  }
  if (!models.includes(value)) {
    errors.push(issue(at, "unsupported_model", "Model override is not in the verified catalogue"));
  }
}

function checkSpeedOrEffort(value: unknown, at: string, errors: WorkflowIssue[], exposed: boolean, label: string): void {
  if (value === undefined || value === "inherit") return;
  if (!exposed) {
    errors.push(issue(at, "unsupported_capability", `${label} override is not exposed by the installed runtime`));
    return;
  }
  if (typeof value !== "string" || !MODE_ID.test(value)) {
    errors.push(issue(at, "invalid", `${label} is invalid`));
  }
}

function isVarPath(value: unknown): value is { var: string } {
  return isRecord(value) && typeof value.var === "string" && Object.keys(value).length === 1;
}

function checkAttachment(value: unknown, scope: Scope, at: string, errors: WorkflowIssue[]): void {
  checkExpr(value, scope, at, errors, 1);
  if (isRecord(value) && "literal" in value) {
    const literal = value.literal;
    errors.push(issue(at, "invalid_attachment", "Attachment must be a variable path or expression, not a raw path"));
    if (typeof literal === "string" && (literal.includes("..") || literal.startsWith("/") || literal.includes("\\") || /^[A-Za-z]:[\\/]/.test(literal))) {
      errors.push(issue(at, "invalid_attachment", "Attachment path escapes the workspace"));
    }
  }
}

function assignName(name: string | null, scope: Scope, at: string, errors: WorkflowIssue[], kind: VarKind = "unknown"): void {
  if (name === null) return;
  if (isBuiltin(name)) {
    errors.push(issue(at, "readonly_builtin", `Built-in ${name} is read-only`));
    return;
  }
  scope.set(name, kind);
}

function walkBlocks(
  blocks: unknown,
  scope: Scope,
  at: string,
  errors: WorkflowIssue[],
  ids: Set<string>,
  depth: number,
  counter: { count: number },
  ctx: ValidateCtx,
): void {
  if (!Array.isArray(blocks)) {
    errors.push(issue(at, "invalid", "Blocks must be an array"));
    return;
  }
  if (depth > WORKFLOW_MAX_NESTING) {
    errors.push(issue(at, "oversize", "Block nesting exceeds the cap"));
    return;
  }
  blocks.forEach((block, index) => {
    const path = `${at}[${index}]`;
    counter.count += 1;
    if (counter.count > WORKFLOW_MAX_BLOCKS) {
      errors.push(issue(path, "oversize", "Block count exceeds the cap"));
      return;
    }
    if (!isRecord(block)) {
      errors.push(issue(path, "invalid", "Block must be an object"));
      return;
    }
    const id = requireIdent(block.id, `${path}.id`, errors, "Block id");
    if (id !== null) {
      if (ids.has(id)) errors.push(issue(`${path}.id`, "duplicate_id", `Duplicate block id ${id}`));
      ids.add(id);
    }
    optionalText(block.label, WORKFLOW_MAX_LABEL, `${path}.label`, errors);
    optionalText(block.description, WORKFLOW_MAX_DESCRIPTION, `${path}.description`, errors);
    const type = block.type;
    if (typeof type !== "string" || !(WORKFLOW_BLOCK_TYPES as readonly string[]).includes(type)) {
      errors.push(issue(`${path}.type`, "unknown_block", "Unknown block type"));
      return;
    }
    rejectUnknownKeys(block, BLOCK_KEYS[type] ?? new Set(), path, errors);
    if (type === "prompt") {
      for (const key of FORBIDDEN_PROMPT_KEYS) {
        if (key in block) {
          errors.push(issue(`${path}.${key}`, "forbidden_field", "Prompt blocks cannot change credential or project scope"));
        }
      }
      if (typeof block.label !== "string" || block.label.trim() === "") {
        errors.push(issue(`${path}.label`, "invalid", "Prompt label is required"));
      }
      checkTemplate(block.template, scope, `${path}.template`, errors);
      checkModeOrInherit(block.nativeMode, `${path}.nativeMode`, errors, ctx.modes);
      checkModelOrInherit(block.model, `${path}.model`, errors, ctx.models);
      checkSpeedOrEffort(block.speed, `${path}.speed`, errors, ctx.speedExposed, "Speed");
      checkSpeedOrEffort(block.effort, `${path}.effort`, errors, ctx.effortExposed, "Effort");
      if (block.attachments !== undefined) {
        const attachments = Array.isArray(block.attachments) ? block.attachments : [block.attachments];
        if (attachments.length > WORKFLOW_MAX_ATTACHMENTS) {
          errors.push(issue(`${path}.attachments`, "invalid", "Attachments must be a bounded array"));
        } else {
          attachments.forEach((item, attachIndex) => {
            checkAttachment(item, scope, `${path}.attachments[${attachIndex}]`, errors);
          });
        }
      }
      optionalBool(block.includeUserAttachments, `${path}.includeUserAttachments`, errors);
      optionalBool(block.acceptanceRequired, `${path}.acceptanceRequired`, errors);
      optionalBool(block.waitForUser, `${path}.waitForUser`, errors);
      optionalBool(block.requirePlanReview, `${path}.requirePlanReview`, errors);
      optionalBool(block.requireApprovalBeforeNext, `${path}.requireApprovalBeforeNext`, errors);
      optionalBool(block.autoProgress, `${path}.autoProgress`, errors);
      if (block.expectedArtifacts !== undefined) {
        if (!Array.isArray(block.expectedArtifacts) || block.expectedArtifacts.length > 16) {
          errors.push(issue(`${path}.expectedArtifacts`, "invalid", "Expected artifacts must be a bounded array"));
        } else {
          block.expectedArtifacts.forEach((item, artifactIndex) => {
            if (typeof item !== "string" || item === "" || item.length > 256) {
              errors.push(issue(`${path}.expectedArtifacts[${artifactIndex}]`, "invalid", "Expected artifact is invalid"));
            }
          });
        }
      }
      if (block.planDirectory !== undefined && (typeof block.planDirectory !== "string" || block.planDirectory === "" || block.planDirectory.length > 191 || block.planDirectory.includes("..") || block.planDirectory.startsWith("/") || block.planDirectory.includes("\\"))) {
        errors.push(issue(`${path}.planDirectory`, "invalid", "Plan directory is invalid"));
      } else if (typeof block.planDirectory === "string") {
        checkOptionalPathTemplate(block.planDirectory, scope, `${path}.planDirectory`, errors);
      }
      if (block.attachmentChangePolicy !== undefined && block.attachmentChangePolicy !== "fail" && block.attachmentChangePolicy !== "ask" && block.attachmentChangePolicy !== "reread") {
        errors.push(issue(`${path}.attachmentChangePolicy`, "invalid", "Attachment change policy must be fail, ask, or reread"));
      }
      if (block.timeoutMs !== undefined && (!Number.isInteger(block.timeoutMs) || (block.timeoutMs as number) < 0 || (block.timeoutMs as number) > 86_400_000)) {
        errors.push(issue(`${path}.timeoutMs`, "invalid", "Timeout is invalid"));
      }
      if (block.retryPolicy !== undefined) {
        if (!isRecord(block.retryPolicy)) {
          errors.push(issue(`${path}.retryPolicy`, "invalid", "Retry policy must be an object"));
        } else {
          rejectUnknownKeys(block.retryPolicy, RETRY_KEYS, `${path}.retryPolicy`, errors);
          if (block.retryPolicy.maxAttempts !== undefined && (!Number.isInteger(block.retryPolicy.maxAttempts) || (block.retryPolicy.maxAttempts as number) < 0 || (block.retryPolicy.maxAttempts as number) > 5)) {
            errors.push(issue(`${path}.retryPolicy.maxAttempts`, "invalid", "Retry attempts are invalid"));
          }
          if (block.retryPolicy.retryOn !== undefined) {
            if (!Array.isArray(block.retryPolicy.retryOn) || block.retryPolicy.retryOn.length < 1 || block.retryPolicy.retryOn.length > 8) {
              errors.push(issue(`${path}.retryPolicy.retryOn`, "invalid", "Retry reasons are invalid"));
            } else {
              block.retryPolicy.retryOn.forEach((reason, reasonIndex) => {
                if (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(reason)) {
                  errors.push(issue(`${path}.retryPolicy.retryOn[${reasonIndex}]`, "invalid", "Retry reason is invalid"));
                }
              });
            }
          }
        }
      }
      if (block.saveResultAs !== undefined) {
        assignName(
          requireIdent(block.saveResultAs, `${path}.saveResultAs`, errors, "Result variable"),
          scope,
          `${path}.saveResultAs`,
          errors,
          block.resultType === "json" ? "unknown" : "string",
        );
      }
      if (block.resultType !== undefined && block.resultType !== "text" && block.resultType !== "json") {
        errors.push(issue(`${path}.resultType`, "invalid", "Result type must be text or json"));
      }
      return;
    }
    if (type === "discover_files") {
      if (block.root !== "primary" && (typeof block.root !== "string" || !IDENT.test(block.root))) {
        errors.push(issue(`${path}.root`, "invalid", "Discovery root is invalid"));
      }
      if (typeof block.glob !== "string" || block.glob === "" || block.glob.length > 256 || block.glob.includes("..") || block.glob.startsWith("/")) {
        errors.push(issue(`${path}.glob`, "invalid", "Discovery glob is invalid"));
      } else {
        checkOptionalPathTemplate(block.glob, scope, `${path}.glob`, errors);
      }
      if (block.sort !== undefined && block.sort !== "natural" && block.sort !== "name" && block.sort !== "numeric") {
        errors.push(issue(`${path}.sort`, "invalid", "Discovery sort is invalid"));
      }
      if (typeof block.glob === "string" && ["*", "**", "**/*", "*.*"].includes(block.glob.trim())) {
        errors.push(issue(`${path}.glob`, "unbounded_glob", "Discovery glob is unbounded"));
      }
      if (block.exclude !== undefined) {
        if (!Array.isArray(block.exclude) || block.exclude.length > 32) {
          errors.push(issue(`${path}.exclude`, "invalid", "Exclude patterns must be a bounded array"));
        } else {
          block.exclude.forEach((item, excludeIndex) => {
            if (typeof item !== "string" || item === "" || item.length > 128 || item.includes("..") || item.startsWith("/")) {
              errors.push(issue(`${path}.exclude[${excludeIndex}]`, "invalid", "Exclude pattern is invalid"));
            }
          });
        }
      }
      if (block.runDirectory !== undefined && (typeof block.runDirectory !== "string" || block.runDirectory === "" || block.runDirectory.length > 191 || block.runDirectory.includes("..") || block.runDirectory.startsWith("/") || block.runDirectory.includes("\\"))) {
        errors.push(issue(`${path}.runDirectory`, "invalid", "Run directory is invalid"));
      } else if (typeof block.runDirectory === "string") {
        checkOptionalPathTemplate(block.runDirectory, scope, `${path}.runDirectory`, errors);
      }
      if (block.masterBasename !== undefined && (typeof block.masterBasename !== "string" || block.masterBasename === "" || block.masterBasename.length > 191 || block.masterBasename.includes("/") || block.masterBasename.includes(".."))) {
        errors.push(issue(`${path}.masterBasename`, "invalid", "Master plan basename is invalid"));
      } else if (typeof block.masterBasename === "string") {
        checkOptionalPathTemplate(block.masterBasename, scope, `${path}.masterBasename`, errors);
      }
      assignName(requireIdent(block.saveAs, `${path}.saveAs`, errors, "Discovery variable"), scope, `${path}.saveAs`, errors, "refArray");
      for (const key of ["minItems", "maxItems"] as const) {
        if (block[key] !== undefined && (!Number.isInteger(block[key]) || (block[key] as number) < 0)) {
          errors.push(issue(`${path}.${key}`, "invalid", "Item bound is invalid"));
        }
      }
      if (Number.isInteger(block.minItems) && Number.isInteger(block.maxItems) && (block.minItems as number) > (block.maxItems as number)) {
        errors.push(issue(`${path}.maxItems`, "invalid", "maxItems cannot be smaller than minItems"));
      }
      optionalBool(block.requireContiguousIndex, `${path}.requireContiguousIndex`, errors);
      return;
    }
    if (type === "set_variable") {
      const name = requireIdent(block.name, `${path}.name`, errors, "Variable name");
      if (name !== null && isBuiltin(name)) {
        errors.push(issue(`${path}.name`, "readonly_builtin", `Built-in ${name} is read-only`));
      } else {
        assignName(name, scope, `${path}.name`, errors, inferExprKind(block.value, scope));
      }
      checkExpr(block.value, scope, `${path}.value`, errors, 1);
      return;
    }
    if (type === "for_each") {
      if (!isVarPath(block.items)) {
        errors.push(issue(`${path}.items`, "invalid_path", "for_each items must be a variable path"));
      }
      checkExpr(block.items, scope, `${path}.items`, errors, 1);
      const itemsKind = inferExprKind(block.items, scope);
      if (isVarPath(block.items) && !isArrayKind(itemsKind)) {
        errors.push(issue(`${path}.items`, "invalid_path", "for_each items must resolve to an array"));
      }
      const itemKind: VarKind = itemsKind === "refArray" ? "ref" : "unknown";
      const itemVar = requireIdent(block.itemVar, `${path}.itemVar`, errors, "Loop item variable");
      const child = new Map(scope);
      if (itemVar !== null) {
        if (isBuiltin(itemVar)) {
          errors.push(issue(`${path}.itemVar`, "readonly_builtin", `Built-in ${itemVar} is read-only`));
        } else {
          child.set(itemVar, itemKind);
        }
      }
      child.set("iterationIndex", "number");
      child.set("totalIterations", "number");
      child.set("completedIterations", "number");
      child.set("currentItem", itemKind);
      if (block.maxItems !== undefined && (!Number.isInteger(block.maxItems) || (block.maxItems as number) < 1 || (block.maxItems as number) > 200)) {
        errors.push(issue(`${path}.maxItems`, "invalid", "Loop maxItems is invalid"));
      }
      if (ctx.publish && (!Array.isArray(block.blocks) || block.blocks.length === 0)) {
        errors.push(issue(`${path}.blocks`, "empty_branch", "for_each must contain child blocks"));
      }
      walkBlocks(block.blocks, child, `${path}.blocks`, errors, ids, depth + 1, counter, ctx);
      if (block.exportVars !== undefined) {
        if (!Array.isArray(block.exportVars) || block.exportVars.length > 32) {
          errors.push(issue(`${path}.exportVars`, "invalid", "Loop export variables are invalid"));
        } else {
          block.exportVars.forEach((name, exportIndex) => {
            const ident = requireIdent(name, `${path}.exportVars[${exportIndex}]`, errors, "Export variable");
            if (ident !== null && !child.has(ident)) {
              errors.push(issue(`${path}.exportVars[${exportIndex}]`, "unknown_variable", `Unknown variable ${ident}`));
            }
            if (ident !== null) scope.set(ident, child.get(ident) ?? "unknown");
          });
        }
      }
      return;
    }
    if (type === "if") {
      checkExpr(block.condition, scope, `${path}.condition`, errors, 1);
      if (block.condition !== undefined && !isBooleanExpr(block.condition, scope)) {
        errors.push(issue(`${path}.condition`, "invalid_expression", "if condition must be a boolean expression"));
      }
      const thenBlocks = Array.isArray(block.then) ? block.then : [];
      const elseBlocks = Array.isArray(block.else) ? block.else : [];
      if (ctx.publish && thenBlocks.length === 0 && elseBlocks.length === 0) {
        errors.push(issue(path, "impossible_branch", "if must contain a then or else block"));
      }
      if (isRecord(block.condition) && block.condition.literal === false && thenBlocks.length > 0) {
        errors.push(issue(`${path}.condition`, "impossible_branch", "A false condition cannot reach the then branch"));
      }
      if (isRecord(block.condition) && block.condition.literal === true && elseBlocks.length > 0) {
        errors.push(issue(`${path}.condition`, "impossible_branch", "A true condition cannot reach the else branch"));
      }
      walkBlocks(block.then, new Map(scope), `${path}.then`, errors, ids, depth + 1, counter, ctx);
      if (block.else !== undefined) {
        walkBlocks(block.else, new Map(scope), `${path}.else`, errors, ids, depth + 1, counter, ctx);
      }
      return;
    }
    if (block.template !== undefined) {
      checkTemplate(block.template, scope, `${path}.template`, errors);
    }
    if (block.saveAs !== undefined) {
      assignName(requireIdent(block.saveAs, `${path}.saveAs`, errors, "Approval variable"), scope, `${path}.saveAs`, errors, "string");
    }
    if (ctx.publish && (block.decisions === undefined || (Array.isArray(block.decisions) && block.decisions.length === 0))) {
      errors.push(issue(`${path}.decisions`, "invalid", "Approval decisions are required"));
    }
    if (block.decisions !== undefined) {
      if (!Array.isArray(block.decisions) || block.decisions.length < 1 || block.decisions.length > 8) {
        errors.push(issue(`${path}.decisions`, "invalid", "Approval decisions are invalid"));
      } else {
        block.decisions.forEach((decision, decisionIndex) => {
          requireIdent(decision, `${path}.decisions[${decisionIndex}]`, errors, "Decision");
        });
      }
    }
  });
}

function checkInputs(inputs: unknown, scope: Scope, errors: WorkflowIssue[]): void {
  if (!Array.isArray(inputs)) {
    errors.push(issue("inputs", "invalid_input", "Inputs must be an array"));
    return;
  }
  if (inputs.length > WORKFLOW_MAX_INPUTS) {
    errors.push(issue("inputs", "oversize", "Input count exceeds the cap"));
  }
  const names = new Set<string>();
  inputs.forEach((input, index) => {
    const path = `inputs[${index}]`;
    if (!isRecord(input)) {
      errors.push(issue(path, "invalid_input", "Input declaration must be an object"));
      return;
    }
    rejectUnknownKeys(input, INPUT_KEYS, path, errors);
    const name = requireIdent(input.name, `${path}.name`, errors, "Input name");
    if (name !== null) {
      if (isBuiltin(name)) errors.push(issue(`${path}.name`, "invalid_input", "Input name cannot reuse a built-in"));
      if (names.has(name)) errors.push(issue(`${path}.name`, "invalid_input", "Duplicate input name"));
      names.add(name);
      scope.set(name, inputKind(input.type));
    }
    if (typeof input.type !== "string" || !INPUT_TYPES.has(input.type)) {
      errors.push(issue(`${path}.type`, "invalid_input", "Input type is invalid"));
    }
    if (typeof input.required !== "boolean") {
      errors.push(issue(`${path}.required`, "invalid_input", "Input required flag must be boolean"));
    }
    if ("default" in input) {
      checkLiteral(input.default, `${path}.default`, errors, 1);
      if (!defaultMatchesType(input.type, input.default)) {
        errors.push(issue(`${path}.default`, "invalid_input", "Input default does not match the declared type"));
      }
    }
  });
}

export function emptyWorkflowDraft(name = "Untitled workflow"): Record<string, unknown> {
  return {
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    name,
    inputs: [],
    blocks: [],
  };
}

export function validateWorkflowProgram(program: unknown, options?: WorkflowValidateOptions): WorkflowValidation {
  const errors: WorkflowIssue[] = [];
  const ctx = resolveCtx(options);
  if (!isRecord(program)) {
    return { ok: false, errors: [issue("", "invalid", "Workflow program must be an object")] };
  }
  if (encodedSize(program) > WORKFLOW_MAX_JSON_BYTES) {
    errors.push(issue("", "oversize", "Workflow JSON exceeds the size cap"));
  }
  rejectUnknownKeys(program, PROGRAM_KEYS, "", errors);
  if (program.schemaVersion !== WORKFLOW_SCHEMA_VERSION) {
    errors.push(issue("schemaVersion", "unknown_schema", "Unknown workflow schemaVersion"));
  }
  optionalText(program.name, WORKFLOW_MAX_NAME, "name", errors);
  optionalText(program.description, WORKFLOW_MAX_DESCRIPTION, "description", errors);
  const scope: Scope = builtinScope();
  if (!Array.isArray(program.inputs)) {
    errors.push(issue("inputs", "invalid_input", "Inputs must be an array"));
  } else {
    checkInputs(program.inputs, scope, errors);
  }
  const ids = new Set<string>();
  const counter = { count: 0 };
  walkBlocks(program.blocks, scope, "blocks", errors, ids, 1, counter, ctx);
  if (ctx.publish && (!Array.isArray(program.blocks) || program.blocks.length === 0)) {
    errors.push(issue("blocks", "empty_publish", "A published workflow needs at least one block"));
  }
  return { ok: errors.length === 0, errors };
}

export function validateSampleInputs(program: unknown, sampleInputs: unknown): WorkflowIssue[] {
  const errors: WorkflowIssue[] = [];
  if (sampleInputs === undefined || sampleInputs === null) return errors;
  if (!isRecord(sampleInputs)) {
    errors.push(issue("sampleInputs", "invalid_input", "Sample inputs must be an object"));
    return errors;
  }
  const declared = new Map<string, string>();
  if (isRecord(program) && Array.isArray(program.inputs)) {
    for (const input of program.inputs) {
      if (isRecord(input) && typeof input.name === "string" && typeof input.type === "string") {
        declared.set(input.name, input.type);
      }
    }
  }
  for (const [name, value] of Object.entries(sampleInputs)) {
    const type = declared.get(name);
    if (!type) {
      errors.push(issue(`sampleInputs.${name}`, "unknown_input", `Unknown input ${name}`));
      continue;
    }
    if (!defaultMatchesType(type, value)) {
      errors.push(issue(`sampleInputs.${name}`, "invalid_input", `Sample input ${name} does not match the declared type`));
    }
  }
  return errors;
}

export function countWorkflowBlocks(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0;
  let count = 0;
  for (const block of blocks) {
    count += 1;
    if (!isRecord(block)) continue;
    if (block.type === "for_each") count += countWorkflowBlocks(block.blocks);
    if (block.type === "if") {
      count += countWorkflowBlocks(block.then);
      count += countWorkflowBlocks(block.else);
    }
  }
  return count;
}

function sampleLength(items: unknown, samples: Record<string, unknown>): number | null {
  if (!isVarPath(items)) return null;
  const root = rootName(items.var);
  const value = samples[root];
  if (Array.isArray(value) && items.var === root) return value.length;
  return null;
}

function previewBlocks(
  blocks: unknown,
  at: string,
  samples: Record<string, unknown>,
  totals: { prompts: number; estimate: boolean },
): WorkflowPreviewStep[] {
  if (!Array.isArray(blocks)) return [];
  const steps: WorkflowPreviewStep[] = [];
  blocks.forEach((block, index) => {
    if (!isRecord(block)) return;
    const path = `${at}[${index}]`;
    const step: WorkflowPreviewStep = {
      path,
      id: typeof block.id === "string" ? block.id : "",
      type: typeof block.type === "string" ? block.type : "",
      label: typeof block.label === "string" && block.label !== "" ? block.label : typeof block.id === "string" ? block.id : path,
    };
    if (block.type === "prompt") totals.prompts += 1;
    if (block.type === "for_each") {
      const length = sampleLength(block.items, samples);
      step.iterations = length;
      step.estimate = length === null;
      if (length === null) {
        totals.estimate = true;
        step.note = "Loop length is unknown. Totals that include this loop are estimates.";
      } else {
        step.note = `Loop length from sample input: ${length}.`;
        totals.prompts += Math.max(0, length - 1) * countPrompts(block.blocks);
      }
      step.children = previewBlocks(block.blocks, `${path}.blocks`, samples, totals);
    }
    if (block.type === "if") {
      step.children = [
        ...previewBlocks(block.then, `${path}.then`, samples, totals).map((child) => ({ ...child, note: child.note ?? "then" })),
        ...previewBlocks(block.else, `${path}.else`, samples, totals).map((child) => ({ ...child, note: child.note ?? "else" })),
      ];
    }
    steps.push(step);
  });
  return steps;
}

function countPrompts(blocks: unknown): number {
  if (!Array.isArray(blocks)) return 0;
  let count = 0;
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type === "prompt") count += 1;
    if (block.type === "for_each") count += countPrompts(block.blocks);
    if (block.type === "if") {
      count += countPrompts(block.then);
      count += countPrompts(block.else);
    }
  }
  return count;
}

export function previewWorkflowProgram(program: unknown, sampleInputs?: unknown, sampleResults?: unknown): WorkflowPreview {
  const samples: Record<string, unknown> = {};
  if (isRecord(sampleInputs)) Object.assign(samples, sampleInputs);
  if (isRecord(sampleResults)) Object.assign(samples, sampleResults);
  const totals = { prompts: 0, estimate: false };
  const steps = isRecord(program) ? previewBlocks(program.blocks, "blocks", samples, totals) : [];
  return {
    name: isRecord(program) && typeof program.name === "string" ? program.name : "",
    schemaVersion: isRecord(program) && typeof program.schemaVersion === "number" ? program.schemaVersion : 0,
    blockCount: isRecord(program) ? countWorkflowBlocks(program.blocks) : 0,
    steps,
    promptCount: totals.estimate ? null : totals.prompts,
    estimate: totals.estimate,
    estimateLabel: totals.estimate ? "Dynamic totals are estimates until loop lengths are known." : null,
    createdRun: false,
  };
}
