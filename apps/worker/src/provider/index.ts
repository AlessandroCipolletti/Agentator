/** Production adapter is ACP stdio. The fixture adapter remains test-only. */
export { SIGNED_OFF_ADAPTER } from "./types.js";

export function describeAdapterBoundary(): string {
  return "Grok-only ACP stdio adapter. The fixture adapter is test-only and cannot be selected by production worker config.";
}

export { fixtureAdapterEnabled, runFixtureTurn } from "./fixture.js";
export { GrokAcpAdapter } from "./grok-adapter.js";
export { pinnedCatalogue, validateLocalSelection, CATALOGUE_REVISION } from "./catalogue.js";
export { runProductionTurn } from "../execution/turn.js";
