export function describeWorkspace(): string {
  return "Bounded workspace inventory with stable folder ids and canonical path checks.";
}

export { INVENTORY_MAX_DEPTH, MAX_INVENTORY_FOLDERS, scanWorkspace, stableFolderId } from "./inventory.js";
export { validateWorkspaceCommand, revalidateScope } from "./commands.js";
export { executeWorkspaceCommand } from "./mutate.js";
export { capturePlanArtifact, preparePlanPreview, snapshotPlans } from "./plans.js";
export { parseLocationId, resolveScopedPath } from "./scope.js";
