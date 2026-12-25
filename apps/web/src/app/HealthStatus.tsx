import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { fetchHealth } from "../api/client";
import type { HealthData } from "@agentator/contracts";

type HealthState = {
  loading: boolean;
  health: HealthData | null;
  error: string | null;
  reload: () => void;
};

const HealthContext = createContext<HealthState | null>(null);

export function HealthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [health, setHealth] = useState<HealthData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchHealth()
      .then((data) => {
        setHealth(data);
        setError(null);
      })
      .catch(() => {
        setHealth(null);
        setError("The health endpoint is unavailable.");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const value = useMemo(() => ({ loading, health, error, reload }), [loading, health, error, reload]);
  return <HealthContext.Provider value={value}>{children}</HealthContext.Provider>;
}

export function useHealth(): HealthState {
  const value = useContext(HealthContext);
  if (!value) {
    throw new Error("HealthProvider missing");
  }
  return value;
}
