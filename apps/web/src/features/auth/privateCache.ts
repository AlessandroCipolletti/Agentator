const PRIVATE_KEYS = ["agentator.workspace.cache"];
const DRAFT_PREFIX = "agentator.draft.";

export function clearPrivateCache(): void {
  if (typeof localStorage === "undefined") return;
  for (const key of PRIVATE_KEYS) {
    localStorage.removeItem(key);
  }
  const draftKeys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(DRAFT_PREFIX)) draftKeys.push(key);
  }
  for (const key of draftKeys) {
    localStorage.removeItem(key);
  }
}
