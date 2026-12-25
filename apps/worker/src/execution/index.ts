export function describeExecution(): string {
  return "Native ACP dispatch for production turns. Fixture command execution remains for inventory and test-only turns.";
}

export { executeFixtureCommand, ALLOWED_COMMANDS } from "./fixture.js";
export { runProductionTurn } from "./turn.js";
