const PRIVATE_KEYS = ["agentator.workspace.cache"];

export function clearPrivateCache(): void {
  if (typeof localStorage === "undefined") return;
  for (const key of PRIVATE_KEYS) {
    localStorage.removeItem(key);
  }
}
