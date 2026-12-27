const PRIVATE_KEYS = ["agentator.workspace.cache"];
const DRAFT_PREFIX = "agentator.draft.";

export function clearPrivateCache(): void {
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    void navigator.serviceWorker.getRegistration().then((registration) => {
      registration?.active?.postMessage("CLEAR_PRIVATE");
    });
  }
  if (typeof caches !== "undefined") {
    void caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key))));
  }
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
