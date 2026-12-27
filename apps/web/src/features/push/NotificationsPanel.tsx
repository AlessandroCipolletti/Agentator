import { useCallback, useEffect, useState } from "react";
import type { PushStatus } from "@agentator/contracts";
import {
  deletePushSubscription,
  fetchPushStatus,
  patchPushPreferences,
  registerPushSubscription,
  testPush,
} from "../../api/client";
import { registerServiceWorker, urlBase64ToUint8Array } from "./registerPush";

export function NotificationsPanel() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      setStatus(await fetchPushStatus());
      setError(null);
    } catch {
      setError("Notification settings could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function enablePush() {
    setMessage(null);
    try {
      if (!status?.vapidPublicKey) {
        setError("Push is disabled until VAPID keys are configured on the server.");
        return;
      }
      if (!("Notification" in window) || !("PushManager" in window)) {
        setError("This browser does not support Web Push. The inbox still works.");
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setError("Notification permission was not granted. The inbox still works.");
        return;
      }
      const registration = await registerServiceWorker();
      if (!registration) {
        setError("A service worker is required for push. The inbox still works.");
        return;
      }
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(status.vapidPublicKey),
      });
      const json = subscription.toJSON();
      await registerPushSubscription({
        endpoint: json.endpoint,
        keys: json.keys,
        userAgent: navigator.userAgent.slice(0, 191),
      });
      setMessage("Push registration was saved. Phone delivery is not claimed until the device shows the notification.");
      await reload();
    } catch {
      setError("Push registration failed. The inbox still works.");
    }
  }

  async function disablePush() {
    const registration = await navigator.serviceWorker?.getRegistration();
    const current = await registration?.pushManager.getSubscription();
    const endpointHost = current?.endpoint ? new URL(current.endpoint).host : null;
    const active =
      status?.subscriptions.find((item) => item.active && endpointHost !== null && item.endpointHost === endpointHost) ??
      status?.subscriptions.find((item) => item.active);
    if (!active && !current) {
      setMessage("No active push subscription is registered on this account.");
      return;
    }
    if (active) {
      await deletePushSubscription(active.id);
    }
    await current?.unsubscribe();
    setMessage("Push was unsubscribed. The inbox still works.");
    await reload();
  }

  if (loading) {
    return (
      <section aria-busy="true">
        <h2>Notifications</h2>
        <p>Loading notification settings…</p>
      </section>
    );
  }

  const prefs = status?.preferences;

  return (
    <section className="stack settings-stack">
      <h2>Notifications</h2>
      <p>The inbox is authoritative. Push is best effort and never approves a request.</p>
      <p>
        iPhone notifications need iOS 16.4 or later, this app added to the Home Screen, and explicit permission. Regular Safari stays usable without push.
      </p>
      <ol>
        <li>Open this site in Safari on the iPhone.</li>
        <li>Use Share, then Add to Home Screen.</li>
        <li>Open Agentator from the Home Screen icon.</li>
        <li>Return here, enable notifications, then send a test.</li>
      </ol>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {message ? <p>{message}</p> : null}
      <p>VAPID configured: {status?.vapidConfigured ? "yes" : "no"}</p>
      <p>Notification permission: {"Notification" in window ? Notification.permission : "unsupported"}</p>
      <p>Active subscriptions: {status?.subscriptions.filter((item) => item.active).length ?? 0}</p>
      <ul className="device-list">
        {(status?.subscriptions ?? []).map((item) => (
          <li key={item.id}>
            {item.endpointHost ?? "unknown host"} · {item.active ? "active" : "inactive"}
          </li>
        ))}
      </ul>
      <div className="row">
        <button type="button" onClick={() => void enablePush()}>
          Enable notifications
        </button>
        <button type="button" onClick={() => void disablePush()}>
          Unsubscribe
        </button>
        <button
          type="button"
          onClick={() => {
            void testPush()
              .then((result) => {
                setMessage(
                  result.phoneDeliveryClaimed
                    ? "A provider result was recorded."
                    : `Test recorded as ${result.status}. Phone delivery is not claimed from a provider accept alone.`,
                );
              })
              .catch(() => setError("Push is disabled or no subscription is registered. The inbox still works."));
          }}
        >
          Send test notification
        </button>
        <button type="button" onClick={() => void enablePush()}>
          Reenable notifications
        </button>
      </div>
      {prefs ? (
        <form
          className="stack"
          key={prefs.revision}
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void patchPushPreferences({
              expectedRevision: prefs.revision,
              nativeRequest: form.get("nativeRequest") === "on",
              seriousFailure: form.get("seriousFailure") === "on",
              quotaBlocked: form.get("quotaBlocked") === "on",
              workflowComplete: form.get("workflowComplete") === "on",
              sessionComplete: form.get("sessionComplete") === "on",
              workerOffline: form.get("workerOffline") === "on",
              includeSessionTitle: form.get("includeSessionTitle") === "on",
            })
              .then(() => reload())
              .catch(() => setError("Notification preferences could not be saved."));
          }}
        >
          <label>
            <input type="checkbox" name="nativeRequest" defaultChecked={prefs.nativeRequest} /> Native questions, permissions, and plan approvals
          </label>
          <label>
            <input type="checkbox" name="seriousFailure" defaultChecked={prefs.seriousFailure} /> Serious failure
          </label>
          <label>
            <input type="checkbox" name="quotaBlocked" defaultChecked={prefs.quotaBlocked} /> Quota blocked
          </label>
          <label>
            <input type="checkbox" name="workflowComplete" defaultChecked={prefs.workflowComplete} /> Final workflow completion
          </label>
          <label>
            <input type="checkbox" name="sessionComplete" defaultChecked={prefs.sessionComplete} /> Manual session completion when the queue is drained
          </label>
          <label>
            <input type="checkbox" name="workerOffline" defaultChecked={prefs.workerOffline} /> Worker offline during active work
          </label>
          <label>
            <input type="checkbox" name="includeSessionTitle" defaultChecked={prefs.includeSessionTitle} /> Include a safe session title on the lock screen
          </label>
          <button type="submit">Save notification preferences</button>
        </form>
      ) : null}
    </section>
  );
}
