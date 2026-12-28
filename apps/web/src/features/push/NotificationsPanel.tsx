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

  async function sendTest() {
    try {
      const result = await testPush();
      setMessage(
        result.phoneDeliveryClaimed
          ? "A provider result was recorded."
          : `Test recorded as ${result.status}. Phone delivery is not claimed from a provider accept alone.`,
      );
    } catch {
      setError("Push is disabled or no subscription is registered. The inbox still works.");
    }
  }

  if (loading) {
    return (
      <section aria-busy="true" className="stack settings-stack">
        <h2>Notifications</h2>
        <p>Loading notification settings…</p>
      </section>
    );
  }

  const prefs = status?.preferences;
  const subscriptions = status?.subscriptions ?? [];

  return (
    <section className="stack settings-stack">
      <div className="settings-section-head">
        <h2>Notifications</h2>
        <button type="button" onClick={() => void sendTest()}>
          Send test
        </button>
      </div>
      <p>The inbox is authoritative. Push is best effort and never approves a request.</p>
      {error ? (
        <div className="banner banner-error" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      {message ? <p>{message}</p> : null}
      <p className="muted-copy">
        VAPID configured: {status?.vapidConfigured ? "yes" : "no"}. Notification permission:{" "}
        {"Notification" in window ? Notification.permission : "unsupported"}. Active subscriptions:{" "}
        {subscriptions.filter((item) => item.active).length}. Phone delivery claimed: {status?.phoneDeliveryClaimed ? "yes" : "no"}.
      </p>
      <div className="settings-card">
        <h3>Registered devices</h3>
        <ul className="device-list settings-list">
          {subscriptions.map((item) => (
            <li key={item.id} className="settings-row">
              <div>
                <strong>{item.endpointHost ?? "unknown host"}</strong>
                <p className="muted-copy">{item.active ? "Registered" : "Inactive"}</p>
              </div>
              <span className={item.active ? "pill ok" : "pill"}>{item.active ? "Enabled" : "Disabled"}</span>
            </li>
          ))}
        </ul>
        {subscriptions.length === 0 ? <p>No registered devices yet.</p> : null}
        <div className="settings-row">
          <div>
            <strong>Add this browser</strong>
            <p className="muted-copy">Enable web push for this device.</p>
          </div>
          <button type="button" onClick={() => void enablePush()}>
            Enable this browser
          </button>
        </div>
        <div className="row">
          <button type="button" onClick={() => void enablePush()}>
            Enable notifications
          </button>
          <button type="button" onClick={() => void disablePush()}>
            Unsubscribe
          </button>
          <button type="button" onClick={() => void sendTest()}>
            Send test notification
          </button>
          <button type="button" onClick={() => void enablePush()}>
            Reenable notifications
          </button>
        </div>
        <details>
          <summary>iPhone install and enable instructions</summary>
          <p>
            iPhone notifications need iOS 16.4 or later, this app added to the Home Screen, and explicit permission. Regular Safari stays usable without push.
          </p>
          <ol>
            <li>Open this site in Safari on the iPhone.</li>
            <li>Use Share, then Add to Home Screen.</li>
            <li>Open Agentator from the Home Screen icon.</li>
            <li>Return here, enable notifications, then send a test.</li>
          </ol>
        </details>
      </div>
      {prefs ? (
        <form
          className="settings-card"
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
          <h3>Notify me when</h3>
          <label className="settings-toggle">
            <span>
              <strong>Native questions, permissions, and plan approvals</strong>
              <em>Clarification, permission, or native plan approval.</em>
            </span>
            <input type="checkbox" name="nativeRequest" defaultChecked={prefs.nativeRequest} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Serious failure</strong>
              <em>An action needs your attention after a blocking error.</em>
            </span>
            <input type="checkbox" name="seriousFailure" defaultChecked={prefs.seriousFailure} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Quota blocked</strong>
              <em>Quota, connection, or another blocking error.</em>
            </span>
            <input type="checkbox" name="quotaBlocked" defaultChecked={prefs.quotaBlocked} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Final workflow completion</strong>
              <em>A workflow run finished.</em>
            </span>
            <input type="checkbox" name="workflowComplete" defaultChecked={prefs.workflowComplete} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Session completed</strong>
              <em>Manual session completion when the queue is drained.</em>
            </span>
            <input type="checkbox" name="sessionComplete" defaultChecked={prefs.sessionComplete} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Worker offline during active work</strong>
              <em>The Mac worker stopped while work was in progress.</em>
            </span>
            <input type="checkbox" name="workerOffline" defaultChecked={prefs.workerOffline} />
          </label>
          <label className="settings-toggle">
            <span>
              <strong>Include a safe session title on the lock screen</strong>
              <em>The inbox remains authoritative if push is denied.</em>
            </span>
            <input type="checkbox" name="includeSessionTitle" defaultChecked={prefs.includeSessionTitle} />
          </label>
          <button type="submit">Save notification preferences</button>
        </form>
      ) : null}
    </section>
  );
}
