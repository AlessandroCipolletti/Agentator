import { WORKFLOW_BLOCK_TYPES, WORKFLOW_BUILTINS, WORKFLOW_LOOP_FIELDS, WORKFLOW_REF_FIELDS } from "@agentator/contracts";

export type WorkflowBlock = Record<string, unknown> & {
  id: string;
  type: string;
};

export type BranchKey = "blocks" | "then" | "else";

export type BlockPath = Array<{ key: BranchKey; index: number }>;

const ID_PREFIX: Record<string, string> = {
  prompt: "p",
  discover_files: "d",
  set_variable: "v",
  for_each: "l",
  if: "i",
  approval: "a",
};

export function isWorkflowBlock(value: unknown): value is WorkflowBlock {
  return !!value && typeof value === "object" && !Array.isArray(value) && typeof (value as WorkflowBlock).id === "string" && typeof (value as WorkflowBlock).type === "string";
}

export function asBlocks(value: unknown): WorkflowBlock[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isWorkflowBlock);
}

export function collectBlockIds(blocks: unknown, into = new Set<string>()): Set<string> {
  for (const block of asBlocks(blocks)) {
    into.add(block.id);
    if (block.type === "for_each") collectBlockIds(block.blocks, into);
    if (block.type === "if") {
      collectBlockIds(block.then, into);
      collectBlockIds(block.else, into);
    }
  }
  return into;
}

export function allocateBlockId(blocks: unknown, type: string): string {
  const prefix = ID_PREFIX[type] ?? "b";
  const ids = collectBlockIds(blocks);
  let index = 1;
  while (ids.has(`${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
}

export function defaultBlock(type: string, id: string): WorkflowBlock {
  if (type === "discover_files") {
    return { id, type, label: "Discover files", root: "primary", glob: "plans/*.plan.md", sort: "natural", saveAs: `files${id.slice(1)}`, minItems: 0 };
  }
  if (type === "set_variable") {
    return { id, type, label: "Set variable", name: `value${id.slice(1)}`, value: { literal: "" } };
  }
  if (type === "for_each") {
    return { id, type, label: "For each", items: { var: "userAttachments" }, itemVar: `item${id.slice(1)}`, blocks: [] };
  }
  if (type === "if") {
    return { id, type, label: "If", condition: { op: "present", value: { var: "userPrompt" } }, then: [], else: [] };
  }
  if (type === "approval") {
    return {
      id,
      type,
      label: "Approval",
      template: "Approve this workflow step?",
      saveAs: `approval${id.slice(1)}`,
      decisions: ["approved", "rejected"],
    };
  }
  return {
    id,
    type: "prompt",
    label: "Prompt",
    template: "{{userPrompt}}",
    nativeMode: "inherit",
    waitForUser: true,
    retryPolicy: { maxAttempts: 0 },
  };
}

function cloneBlocks(blocks: WorkflowBlock[]): WorkflowBlock[] {
  return blocks.map((block) => {
    const next: WorkflowBlock = { ...block };
    if (block.type === "for_each") next.blocks = cloneBlocks(asBlocks(block.blocks));
    if (block.type === "if") {
      next.then = cloneBlocks(asBlocks(block.then));
      next.else = cloneBlocks(asBlocks(block.else));
    }
    return next;
  });
}

function listAt(blocks: WorkflowBlock[], path: BlockPath): WorkflowBlock[] {
  if (path.length === 0) return blocks;
  const [head, ...rest] = path;
  const block = blocks[head.index];
  if (!block) return [];
  if (rest.length === 0) return asBlocks(block[head.key]);
  return listAt(asBlocks(block[head.key]), rest);
}

function replaceList(blocks: WorkflowBlock[], path: BlockPath, nextList: WorkflowBlock[]): WorkflowBlock[] {
  if (path.length === 0) return nextList;
  const [head, ...rest] = path;
  return blocks.map((block, index) => {
    if (index !== head.index) return block;
    const child = asBlocks(block[head.key]);
    return { ...block, [head.key]: rest.length === 0 ? nextList : replaceList(child, rest, nextList) };
  });
}

export function insertBlock(blocks: unknown, parentPath: BlockPath, index: number, block: WorkflowBlock): WorkflowBlock[] {
  const root = cloneBlocks(asBlocks(blocks));
  const list = [...listAt(root, parentPath)];
  const at = Math.max(0, Math.min(index, list.length));
  list.splice(at, 0, block);
  return replaceList(root, parentPath, list);
}

export function deleteBlock(blocks: unknown, path: BlockPath): WorkflowBlock[] {
  if (path.length === 0) return asBlocks(blocks);
  const parent = path.slice(0, -1);
  const last = path[path.length - 1];
  const root = cloneBlocks(asBlocks(blocks));
  const list = listAt(root, parent).filter((_, index) => index !== last.index);
  return replaceList(root, parent, list);
}

export function moveBlock(blocks: unknown, path: BlockPath, direction: -1 | 1): WorkflowBlock[] {
  if (path.length === 0) return asBlocks(blocks);
  const parent = path.slice(0, -1);
  const last = path[path.length - 1];
  const root = cloneBlocks(asBlocks(blocks));
  const list = [...listAt(root, parent)];
  const target = last.index + direction;
  if (target < 0 || target >= list.length) return root;
  const [item] = list.splice(last.index, 1);
  if (!item) return root;
  list.splice(target, 0, item);
  return replaceList(root, parent, list);
}

export function updateBlock(blocks: unknown, path: BlockPath, patch: Record<string, unknown>): WorkflowBlock[] {
  if (path.length === 0) return asBlocks(blocks);
  const parent = path.slice(0, -1);
  const last = path[path.length - 1];
  const root = cloneBlocks(asBlocks(blocks));
  const list = listAt(root, parent).map((block, index) => (index === last.index ? { ...block, ...patch, id: block.id, type: block.type } : block));
  return replaceList(root, parent, list);
}

export function blockAt(blocks: unknown, path: BlockPath): WorkflowBlock | null {
  if (path.length === 0) return null;
  const parent = path.slice(0, -1);
  const last = path[path.length - 1];
  return listAt(asBlocks(blocks), parent)[last.index] ?? null;
}

function assignedNames(block: WorkflowBlock): string[] {
  const names: string[] = [];
  if (typeof block.saveResultAs === "string") names.push(block.saveResultAs);
  if (typeof block.saveAs === "string") names.push(block.saveAs);
  if (typeof block.name === "string" && block.type === "set_variable") names.push(block.name);
  return names;
}

function pickerPaths(names: Iterable<string>, refs: Set<string>): string[] {
  const paths: string[] = [];
  for (const name of names) {
    paths.push(name);
    if (refs.has(name)) {
      for (const field of WORKFLOW_REF_FIELDS) paths.push(`${name}.${field}`);
    }
  }
  return paths;
}

export function variablesAt(program: { inputs?: unknown; blocks?: unknown }, path: BlockPath): string[] {
  const names = new Set<string>(WORKFLOW_BUILTINS);
  const refs = new Set<string>();
  const arrays = new Set<string>(["userAttachments"]);
  if (Array.isArray(program.inputs)) {
    for (const input of program.inputs) {
      if (input && typeof input === "object" && typeof (input as { name?: unknown }).name === "string") {
        names.add((input as { name: string }).name);
      }
    }
  }
  const walk = (blocks: WorkflowBlock[], listPath: BlockPath, loopNames: string[], loopRefs: string[], branch: BranchKey) => {
    for (const name of loopNames) names.add(name);
    for (const name of loopRefs) refs.add(name);
    for (let index = 0; index < blocks.length; index += 1) {
      const here = [...listPath, { key: branch, index }];
      const same = here.length === path.length && here.every((step, stepIndex) => step.key === path[stepIndex]?.key && step.index === path[stepIndex]?.index);
      if (same) return true;
      const block = blocks[index];
      if (!block) continue;
      if (block.type === "for_each") {
        const childLoop = [...loopNames];
        const childRefs = [...loopRefs];
        if (typeof block.itemVar === "string") {
          childLoop.push(block.itemVar);
          const itemsVar = block.items && typeof block.items === "object" && typeof (block.items as { var?: unknown }).var === "string"
            ? (block.items as { var: string }).var
            : "";
          if (arrays.has(itemsVar) || itemsVar === "userAttachments") childRefs.push(block.itemVar, "currentItem");
        }
        childLoop.push(...WORKFLOW_LOOP_FIELDS);
        if (childRefs.includes("currentItem") || childRefs.includes(typeof block.itemVar === "string" ? block.itemVar : "")) {
          childRefs.push("currentItem");
        }
        const childList = here.length === 0 ? [] : [...here.slice(0, -1), { key: "blocks" as const, index: here[here.length - 1]?.index ?? 0 }];
        if (walk(asBlocks(block.blocks), childList, childLoop, childRefs, "blocks")) return true;
      }
      if (block.type === "if") {
        const thenList = [...here.slice(0, -1), { key: "then" as const, index: here[here.length - 1]?.index ?? 0 }];
        const elseList = [...here.slice(0, -1), { key: "else" as const, index: here[here.length - 1]?.index ?? 0 }];
        if (walk(asBlocks(block.then), thenList, loopNames, loopRefs, "then")) return true;
        if (walk(asBlocks(block.else), elseList, loopNames, loopRefs, "else")) return true;
      }
      if (block.type === "discover_files" && typeof block.saveAs === "string") {
        arrays.add(block.saveAs);
        refs.add(block.saveAs);
      }
      for (const name of assignedNames(block)) names.add(name);
    }
    return false;
  };
  walk(asBlocks(program.blocks), [], [], [], "blocks");
  return pickerPaths(names, refs);
}

export function arrayVariablesAt(program: { inputs?: unknown; blocks?: unknown }, path: BlockPath): string[] {
  const names = new Set<string>(["userAttachments"]);
  if (Array.isArray(program.inputs)) {
    for (const input of program.inputs) {
      if (input && typeof input === "object" && (input as { type?: unknown }).type === "array" && typeof (input as { name?: unknown }).name === "string") {
        names.add((input as { name: string }).name);
      }
    }
  }
  const walk = (blocks: WorkflowBlock[], listPath: BlockPath, branch: BranchKey) => {
    for (let index = 0; index < blocks.length; index += 1) {
      const here = [...listPath, { key: branch, index }];
      const same = here.length === path.length && here.every((step, stepIndex) => step.key === path[stepIndex]?.key && step.index === path[stepIndex]?.index);
      if (same) return true;
      const block = blocks[index];
      if (!block) continue;
      if (block.type === "discover_files" && typeof block.saveAs === "string") names.add(block.saveAs);
      if (block.type === "set_variable" && typeof block.name === "string") {
        const value = block.value;
        if (value && typeof value === "object" && Array.isArray((value as { literal?: unknown }).literal)) {
          names.add(block.name);
        }
      }
      if (block.type === "for_each") {
        const childList = here.length === 0 ? [] : [...here.slice(0, -1), { key: "blocks" as const, index: here[here.length - 1]?.index ?? 0 }];
        if (walk(asBlocks(block.blocks), childList, "blocks")) return true;
      }
      if (block.type === "if") {
        const thenList = [...here.slice(0, -1), { key: "then" as const, index: here[here.length - 1]?.index ?? 0 }];
        const elseList = [...here.slice(0, -1), { key: "else" as const, index: here[here.length - 1]?.index ?? 0 }];
        if (walk(asBlocks(block.then), thenList, "then")) return true;
        if (walk(asBlocks(block.else), elseList, "else")) return true;
      }
    }
    return false;
  };
  walk(asBlocks(program.blocks), [], "blocks");
  return [...names];
}

export function supportedBlockTypes(): readonly string[] {
  return WORKFLOW_BLOCK_TYPES;
}

export function blockPathPrefix(path: BlockPath): string {
  return path
    .map((step, index) => (index === 0 ? `${step.key}[${step.index}]` : `${step.key}[${step.index}]`))
    .reduce((prefix, part, index) => (index === 0 ? part : `${prefix}.${part}`), "");
}

export function issuesForBlock(errors: Array<{ path: string }>, path: BlockPath): Array<{ path: string }> {
  const prefix = blockPathPrefix(path);
  if (prefix === "") return [];
  return errors.filter((issue) => issue.path === prefix || issue.path.startsWith(`${prefix}.`) || issue.path.startsWith(`${prefix}[`));
}
