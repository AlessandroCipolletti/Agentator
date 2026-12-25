export function describeWorkspace(): string {
  return "Bounded workspace inventory with stable folder ids and canonical path checks.";
}

export { scanWorkspace, stableFolderId } from "./inventory.js";
