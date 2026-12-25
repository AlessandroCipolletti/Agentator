export function describeControlPlane(): string {
  return "Outbound REST polling with heartbeat, claim, and independent control checks.";
}

export { ControlPlaneClient } from "./client.js";
export { nextPollDelayMs, fenceIsCurrent, payloadHash } from "./poll.js";
