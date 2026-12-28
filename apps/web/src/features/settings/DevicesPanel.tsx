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
    <section className="stack settings-stack">
      <h2>Security</h2>
      <div className="settings-card">
        <h3>Access password</h3>
        <div className="settings-row">
          <div>
            <strong>Password configuration</strong>
            <p className="muted-copy">Managed through the server environment file. This page does not change the password.</p>
          </div>
          <span className="pill ok">Configured</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Trusted device lifetime</strong>
            <p className="muted-copy">Sessions expire after 14 days. Browser expiry does not stop worker execution.</p>
          </div>
          <span className="pill">14 days</span>
        </div>
        {session ? (
          <p className="muted-copy">
            This device was issued at {formatWhen(session.issuedAt)} and expires at {formatWhen(session.expiresAt)}.
          </p>
        ) : null}
      </div>
      <div className="settings-card">
        <h3>Active browser sessions</h3>
        {loading ? <p aria-live="polite">Loading devices…</p> : null}
        {error ? (
          <div className="banner banner-error" role="alert">
            <p>{error}</p>
          </div>
        ) : null}
        <ul className="device-list settings-list">
          {devices.map((device) => (
            <li key={device.id} className="settings-row">
              <div>
                <strong>
                  {device.deviceAlias}
                  {device.current ? " (this device)" : ""}
                </strong>
                <p className="muted-copy">Issued {formatWhen(device.issuedAt)}</p>
                <p className="muted-copy">Last used {formatWhen(device.lastUsedAt)}</p>
                <p className="muted-copy">Expires {formatWhen(device.expiresAt)}</p>
              </div>
              <div className="row">
                {device.current ? <span className="pill ok">Current</span> : null}
                <button type="button" onClick={() => void onRevoke(device.id)}>
                  {device.current ? "Revoke device" : "Revoke"}
                </button>
              </div>
            </li>
          ))}
        </ul>
        <div className="settings-row">
          <div>
            <strong>All other sessions</strong>
            <p className="muted-copy">Sign out other devices immediately.</p>
          </div>
          <button type="button" onClick={() => void onRevokeAll()}>
            Revoke all
          </button>
        </div>
        <div className="row">
          <button type="button" onClick={() => void onRevokeAll()}>
            Revoke all devices
          </button>
          <button type="button" onClick={() => void logout()}>
            Log out
          </button>
        </div>
      </div>
      <p className="notice">Worker pairing uses a separate credential from browser sign-in.</p>
    </section>
  );
}
