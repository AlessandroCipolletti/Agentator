export function describeExecution(): string {
  return "Fixture command execution only. Native dispatch is Step 09.";
}

export { executeFixtureCommand, ALLOWED_COMMANDS } from "./fixture.js";
