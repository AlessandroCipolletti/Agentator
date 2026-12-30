/** Open conversation with a loaded session (infinite history scrolls inside the transcript pane). */
export function isLoadedAgentSessionPath(pathname: string): boolean {
  return /^\/conversation\/[^/]+/.test(pathname);
}

/** Reset document/main scroll after route changes (normal pages scroll here; session transcript scrolls separately). */
export function scrollAppPageToTop(): void {
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
  const main = document.getElementById("main");
  if (main) main.scrollTop = 0;
}