import { isApiEnvelope, isHealthData, type HealthData } from "@agentator/contracts";

export async function fetchHealth(): Promise<HealthData> {
  const response = await fetch("/api/v1/health");
  const payload: unknown = await response.json();
  if (!isApiEnvelope(payload) || !payload.ok || !isHealthData(payload.data)) {
    throw new Error("Health response was not a successful envelope");
  }
  return payload.data;
}
