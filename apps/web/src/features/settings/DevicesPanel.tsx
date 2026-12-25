import { useCallback, useEffect, useState } from "react";
import { fetchDevices, revokeAllDevices, revokeDevice } from "../../api/client";
import { useAuth } from "../auth/AuthProvider";
import type { AuthSession } from "@agentator/contracts";

function formatWhen(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

export function DevicesPanel() {
  const { session, logout, clearPrivateState } = useAuth();
  const [devices, setDevices] = useState<AuthSession[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchDevices();
      setDevices(data.devices);
      setError(null);
    } catch (caught) {
      setDevices([]);
      const status = (caught as Error & { status?: number }).status;
      if (status === 401) {
        clearPrivateState();
        return;
      }
      setError("Device sessions are unavailable.");
    } finally {
      setLoading(false);
    }
  }, [clearPrivateState]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function onRevoke(sessionId: string) {
    await revokeDevice(sessionId);
    if (session?.id === sessionId) {
      clearPrivateState();
      return;
    }
    await reload();
  }

  async function onRevokeAll() {
    await revokeAllDevices();
    clearPrivateState();
  }

  return (
    <section className="stack">
      <h2>Password session</h2>
      <p>Trusted devices stay signed in for 14 days. Browser expiry does not stop worker execution.</p>
      {session ? (
        <p>
          This device was issued at {formatWhen(session.issuedAt)} and expires at {formatWhen(session.expiresAt)}.
        </p>
      ) : null}
      {loading ? <p aria-live="polite">Loading devices…</p> : null}
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <ul className="device-list">
        {devices.map((device) => (
          <li key={device.id}>
            <p>
              {device.deviceAlias}
              {device.current ? " (this device)" : ""}
            </p>
            <p>Issued {formatWhen(device.issuedAt)}</p>
            <p>Last used {formatWhen(device.lastUsedAt)}</p>
            <p>Expires {formatWhen(device.expiresAt)}</p>
            <button type="button" onClick={() => void onRevoke(device.id)}>
              Revoke device
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        <button type="button" onClick={() => void onRevokeAll()}>
          Revoke all devices
        </button>
        <button type="button" onClick={() => void logout()}>
          Log out
        </button>
      </div>
    </section>
  );
}
