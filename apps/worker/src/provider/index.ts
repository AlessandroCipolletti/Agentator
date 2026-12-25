/** Step 04 adapter boundary. ACP stdio was signed off in Step 03. No Grok calls here. */
export const SIGNED_OFF_ADAPTER = "acp-stdio";

export function describeAdapterBoundary(): string {
  return "Grok-only adapter boundary; later providers may be added behind this module. The fixture adapter is test-only.";
}

export { fixtureAdapterEnabled, runFixtureTurn } from "./fixture.js";
