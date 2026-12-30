import { useEffect, useState } from "react";
import {
  CircleDot,
  FileSearch,
  GitBranch,
  MessageSquare,
  Plus,
  Repeat,
  ShieldCheck,
  Variable,
} from "lucide-react";
import type { CapabilityCatalogue, WorkflowIssue } from "@agentator/contracts";
import { ConditionField, ExprField, PromptForm } from "./BlockEditor";
import {
  allocateBlockId,
  asBlocks,
  blockAt,
  defaultBlock,
  defaultBlockForInsert,
  deleteBlock,
  blockIdForIssuePath,
  findBlockPath,
  firstBlockId,
  insertBlock,
  issuesForBlock,
  moveBlock,
  nestedListPath,
  stepNumberForBlock,
  supportedBlockTypes,
  updateBlock,
  validationPathForBlock,
  arrayVariablesAt,
  variablesAt,
  type BlockPath,
  type BranchKey,
  type WorkflowBlock,
} from "./tree";

function typeLabel(type: string): string {
  if (type === "discover_files") return "Discover files";
  if (type === "set_variable") return "Set variable";
  if (type === "for_each") return "For each";
  if (type === "if") return "Condition";
  if (type === "approval") return "Approval";
  return "Prompt";
}

function stepSummary(block: WorkflowBlock): string {
  if (block.type === "prompt") {
    const mode = typeof block.nativeMode === "string" ? block.nativeMode : "inherit";
    return `Prompt · ${mode === "inherit" ? "Inherit" : mode === "plan" ? "Plan" : "Agent"}`;
  }
  if (block.type === "for_each") {
    const items = block.items && typeof block.items === "object" && typeof (block.items as { var?: unknown }).var === "string"
      ? (block.items as { var: string }).var
      : "items";
    return `Loop · ${items}`;
  }
  if (block.type === "if") return "Condition";
  if (block.type === "discover_files") return `Discover · ${typeof block.glob === "string" ? block.glob : "files"}`;
  if (block.type === "set_variable") return `Variable · ${typeof block.name === "string" ? block.name : block.id}`;
  if (block.type === "approval") return "Application approval";
  return typeLabel(block.type);
}

function StepIcon({ type }: { type: string }) {
  if (type === "for_each") return <Repeat aria-hidden="true" />;
  if (type === "if") return <GitBranch aria-hidden="true" />;
  if (type === "discover_files") return <FileSearch aria-hidden="true" />;
  if (type === "set_variable") return <Variable aria-hidden="true" />;
  if (type === "approval") return <ShieldCheck aria-hidden="true" />;
  if (type === "prompt") return <MessageSquare aria-hidden="true" />;
  return <CircleDot aria-hidden="true" />;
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

function CanvasStep({
  block,
  path,
  number,
  selectedId,
  onSelect,
}: {
  block: WorkflowBlock;
  path: BlockPath;
  number: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const selected = selectedId === block.id;
  const label = typeof block.label === "string" && block.label !== "" ? block.label : block.id;
  return (
    <div className={block.type === "for_each" || block.type === "if" ? "workflow-canvas-group" : undefined}>
      <button
        type="button"
        className={selected ? "workflow-canvas-step selected" : "workflow-canvas-step"}
        data-block-id={block.id}
        aria-pressed={selected}
        onClick={() => onSelect(block.id)}
      >
        <StepIcon type={block.type} />
        <span>
          <strong>
            {number} · {label}
          </strong>
          <span>{stepSummary(block)}</span>
        </span>
      </button>
      {block.type === "for_each" ? (
        <div className="workflow-canvas-children">
          {asBlocks(block.blocks).length === 0 ? <p className="muted-copy">No loop steps yet.</p> : null}
          <CanvasList
            blocks={asBlocks(block.blocks)}
            parentPath={nestedListPath(path, "blocks")}
            branch="blocks"
            prefix={number}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        </div>
      ) : null}
      {block.type === "if" ? (
        <div className="workflow-canvas-children">
          <p className="workflow-canvas-branch">Then</p>
          {asBlocks(block.then).length === 0 ? <p className="muted-copy">No then steps.</p> : null}
          <CanvasList
            blocks={asBlocks(block.then)}
            parentPath={nestedListPath(path, "then")}
            branch="then"
            prefix={`${number}.then`}
            selectedId={selectedId}
            onSelect={onSelect}
          />
          <p className="workflow-canvas-branch">Else</p>
          {asBlocks(block.else).length === 0 ? <p className="muted-copy">No else steps.</p> : null}
          <CanvasList
            blocks={asBlocks(block.else)}
            parentPath={nestedListPath(path, "else")}
            branch="else"
            prefix={`${number}.else`}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        </div>
      ) : null}
    </div>
  );
}

function CanvasList({
  blocks,
  parentPath,
  branch,
  prefix,
  selectedId,
  onSelect,
}: {
  blocks: WorkflowBlock[];
  parentPath: BlockPath;
  branch: BranchKey;
  prefix: string;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="workflow-canvas-list">
      {blocks.map((block, index) => (
        <CanvasStep
          key={block.id}
          block={block}
          path={[...parentPath, { key: branch, index }]}
          number={prefix === "" ? String(index + 1) : `${prefix}.${index + 1}`}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

function AddStepControls({
  blocks,
  containerPath,
  branch,
  onBlocks,
  onSelect,
  label,
}: {
  blocks: WorkflowBlock[];
  containerPath: BlockPath;
  branch: BranchKey;
  onBlocks: (next: WorkflowBlock[]) => void;
  onSelect: (id: string) => void;
  label: string;
}) {
  const [type, setType] = useState("prompt");
  return (
    <div className="row workflow-add-step">
      <label>
        {label}
        <select value={type} onChange={(event) => setType(event.target.value)}>
          {supportedBlockTypes().map((item) => (
            <option key={item} value={item}>
              {typeLabel(item)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn-secondary"
        onClick={() => {
          const id = allocateBlockId(blocks, type);
          const parentPath = nestedListPath(containerPath, branch);
          onBlocks(
            insertBlock(
              blocks,
              parentPath,
              Number.MAX_SAFE_INTEGER,
              defaultBlockForInsert(blocks, parentPath, Number.MAX_SAFE_INTEGER, type, id),
            ),
          );
          onSelect(id);
        }}
      >
        <Plus aria-hidden="true" />
        {containerPath.length === 0 ? "Add step" : "Insert"}
      </button>
    </div>
  );
}

function Inspector({
  block,
  path,
  blocks,
  program,
  catalogue,
  errors,
  readOnly,
  onBlocks,
  onSelect,
}: {
  block: WorkflowBlock;
  path: BlockPath;
  blocks: WorkflowBlock[];
  program: { inputs?: unknown; blocks?: unknown };
  catalogue: CapabilityCatalogue | null;
  errors: WorkflowIssue[];
  readOnly: boolean;
  onBlocks: (next: WorkflowBlock[]) => void;
  onSelect: (id: string) => void;
}) {
  const variables = variablesAt(program, path);
  const arrayVariables = arrayVariablesAt(program, path);
  const index = path[path.length - 1]?.index ?? 0;
  const parentPath = path.slice(0, -1);
  const siblings = listSiblings(blocks, path);
  const patch = (next: Record<string, unknown>) => onBlocks(updateBlock(blocks, path, next));
  const exportVars = Array.isArray(block.exportVars) ? block.exportVars.filter((item): item is string => typeof item === "string") : [];
  const blockErrors = issuesForBlock(errors, validationPathForBlock(blocks, block.id) ?? "") as WorkflowIssue[];
  const stepNumber = stepNumberForBlock(blocks, block.id);
  const stepName = typeof block.label === "string" && block.label !== "" ? block.label : block.id;
  const [insertBeforeType, setInsertBeforeType] = useState("prompt");
  const [everyN, setEveryN] = useState("4");
  return (
    <aside className="workflow-inspector">
      <h2>Step configuration</h2>
      <p className="workspace-subtitle">
        {stepNumber ? `${stepNumber} · ${stepName}` : stepName}
      </p>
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
        Step name
        <input
          value={typeof block.label === "string" ? block.label : ""}
          maxLength={191}
          onChange={(event) => patch({ label: event.target.value })}
        />
      </label>
      <label>
        Description
        <input
          value={typeof block.description === "string" ? block.description : ""}
          maxLength={1000}
          onChange={(event) => patch({ description: event.target.value === "" ? undefined : event.target.value })}
        />
      </label>
      <label>
        Step type
        <select value={block.type} disabled>
          {supportedBlockTypes().map((item) => (
            <option key={item} value={item}>
              {typeLabel(item)}
            </option>
          ))}
        </select>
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
          <p>Every-N checks belong on a nested condition after the successful blocks of the current item.</p>
          {readOnly ? null : (
            <>
              <AddStepControls blocks={blocks} containerPath={path} branch="blocks" onBlocks={onBlocks} onSelect={onSelect} label="Insert child in loop" />
              <label>
                Every N completed iterations
                <input type="number" min={1} value={everyN} onChange={(event) => setEveryN(event.target.value)} />
              </label>
              <button
                type="button"
                onClick={() => {
                  const n = Number(everyN);
                  if (!Number.isInteger(n) || n < 1) return;
                  const id = allocateBlockId(blocks, "if");
                  const next = {
                    ...defaultBlock("if", id),
                    label: `Every ${n} iterations`,
                    condition: {
                      op: "eq",
                      left: { op: "mod", left: { var: "completedIterations" }, right: { literal: n } },
                      right: { literal: 0 },
                    },
                  };
                  onBlocks(insertBlock(blocks, nestedListPath(path, "blocks"), Number.MAX_SAFE_INTEGER, next));
                  onSelect(id);
                }}
              >
                Insert every-N condition
              </button>
            </>
          )}
        </>
      ) : null}
      {block.type === "if" ? (
        <>
          <ConditionField value={block.condition} variables={variables} onChange={(next) => patch({ condition: next })} />
          {readOnly ? null : (
            <>
              <AddStepControls blocks={blocks} containerPath={path} branch="then" onBlocks={onBlocks} onSelect={onSelect} label="Insert then block" />
              <AddStepControls blocks={blocks} containerPath={path} branch="else" onBlocks={onBlocks} onSelect={onSelect} label="Insert else block" />
            </>
          )}
        </>
      ) : null}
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
      {readOnly ? null : (
        <div className="stack">
          <label>
            Insert before type
            <select value={insertBeforeType} onChange={(event) => setInsertBeforeType(event.target.value)}>
              {supportedBlockTypes().map((item) => (
                <option key={item} value={item}>
                  {typeLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <div className="row">
            <button
              type="button"
              onClick={() => {
                const id = allocateBlockId(blocks, insertBeforeType);
                onBlocks(insertBlock(blocks, parentPath, index, defaultBlockForInsert(blocks, parentPath, index, insertBeforeType, id)));
                onSelect(id);
              }}
            >
              Insert before
            </button>
            <button
              type="button"
              disabled={index === 0}
              onClick={() => {
                onBlocks(moveBlock(blocks, path, -1));
                onSelect(block.id);
              }}
            >
              Move up
            </button>
            <button
              type="button"
              disabled={index >= siblings.length - 1}
              onClick={() => {
                onBlocks(moveBlock(blocks, path, 1));
                onSelect(block.id);
              }}
            >
              Move down
            </button>
            <button
              type="button"
              onClick={() => {
                const next = siblings[index + 1] ?? siblings[index - 1];
                onBlocks(deleteBlock(blocks, path));
                onSelect(next?.id ?? "");
              }}
            >
              Delete block
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

export function BlockEditor({
  blocks,
  program,
  catalogue,
  errors = [],
  onBlocks,
  readOnly = false,
  focusIssuePath = null,
}: {
  blocks: WorkflowBlock[];
  program: { inputs?: unknown; blocks?: unknown };
  catalogue: CapabilityCatalogue | null;
  errors?: WorkflowIssue[];
  onBlocks: (next: WorkflowBlock[]) => void;
  readOnly?: boolean;
  focusIssuePath?: string | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(firstBlockId(blocks));
  useEffect(() => {
    if (selectedId && findBlockPath(blocks, selectedId)) return;
    setSelectedId(firstBlockId(blocks));
  }, [blocks, selectedId]);
  useEffect(() => {
    if (!focusIssuePath) return;
    const id = blockIdForIssuePath(blocks, focusIssuePath);
    if (id) setSelectedId(id);
  }, [blocks, focusIssuePath]);
  const selectedPath = selectedId ? findBlockPath(blocks, selectedId) : null;
  const selected = selectedPath ? blockAt(blocks, selectedPath) : null;
  return (
    <fieldset className="workflow-editor workflow-builder-canvas">
      <legend>{readOnly ? "Read-only steps" : "Workflow steps"}</legend>
      {readOnly ? <p>This published version cannot be edited.</p> : <p>Select a step to edit it. Insert, delete, and move with buttons.</p>}
      <div className="workflow-builder-layout">
        <div className="workflow-canvas">
          {blocks.length === 0 ? <p>No steps yet. Add a step to start this workflow.</p> : null}
          <CanvasList
            blocks={blocks}
            parentPath={[]}
            branch="blocks"
            prefix=""
            selectedId={selectedId}
            onSelect={setSelectedId}
          />
          {readOnly ? null : (
            <AddStepControls blocks={blocks} containerPath={[]} branch="blocks" onBlocks={onBlocks} onSelect={setSelectedId} label="Add step type" />
          )}
        </div>
        {selected && selectedPath ? (
          <fieldset className="workflow-inspector-shell" disabled={readOnly}>
            <Inspector
              block={selected}
              path={selectedPath}
              blocks={blocks}
              program={program}
              catalogue={catalogue}
              errors={errors}
              readOnly={readOnly}
              onBlocks={onBlocks}
              onSelect={setSelectedId}
            />
          </fieldset>
        ) : (
          <aside className="workflow-inspector">
            <h2>Step configuration</h2>
            <p>Select a step to edit its fields.</p>
          </aside>
        )}
      </div>
    </fieldset>
  );
}
