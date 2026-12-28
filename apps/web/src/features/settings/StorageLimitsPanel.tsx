import { useCallback, useEffect, useState } from "react";
import type { StorageLimits } from "@agentator/contracts";
import { deleteAttachment, fetchStorageLimits, patchStorageLimits } from "../../api/client";

export function StorageLimitsPanel() {
  const [limits, setLimits] = useState<StorageLimits | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setLimits(await fetchStorageLimits());
      setError(null);
    } catch {
      setError("Storage limits are unavailable.");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (!limits) {
    return (
      <section className="stack settings-stack">
        <h2>Storage & diagnostics</h2>
        {error ? <p role="alert">{error}</p> : <p>Loading storage limits…</p>}
      </section>
    );
  }

  const unused = limits.unusedAttachments ?? [];

  return (
    <section className="stack settings-stack">
      <h2>Storage & diagnostics</h2>
      <div className="summary-grid settings-summary-grid">
        <div className="summary-card">
          <p className="muted-copy">Database storage</p>
          <p className="summary-value">Not reported</p>
          <p className="muted-copy">Conversations, workflows and metadata stay in MySQL. Size is not exposed by the storage API.</p>
        </div>
        <div className="summary-card">
          <p className="muted-copy">Attachments</p>
          <p className="summary-value">{limits.attachmentCount ?? 0}</p>
          <p className="muted-copy">Stored files. Queued transcriptions: {limits.queuedTranscriptions ?? 0}.</p>
        </div>
      </div>
      <p>Uploads stay in private storage. Host PHP currently caps a file at 2 MiB unless the host limit is raised.</p>
      <p>
        Diagnostic summary: host upload cap {limits.hostUploadMaxBytes ?? "unknown"} bytes, post cap {limits.hostPostMaxBytes ?? "unknown"} bytes,
        stored attachments {limits.attachmentCount ?? 0}, queued transcriptions {limits.queuedTranscriptions ?? 0}.
        Local Whisper runs on the Mac. A missing model is a setup error and does not call a paid speech API.
      </p>
      <div className="settings-card">
        <h3>Retention</h3>
        <div className="settings-row">
          <div>
            <strong>Archived conversations</strong>
            <p className="muted-copy">Retained until the owner restores or leaves them archived. Archive does not delete execution history.</p>
          </div>
          <span className="pill">Retained</span>
        </div>
        <div className="settings-row">
          <div>
            <strong>Unused attachment retention</strong>
            <p className="muted-copy">Unused files older than the retention bound can be deleted below. Active references stay.</p>
          </div>
          <span className="pill">{limits.retentionHours} hours</span>
        </div>
      </div>
      <div className="settings-card">
        <h3>Storage limits</h3>
        <label>
          Max file bytes
          <input
            type="number"
            value={limits.maxFileBytes}
            onChange={(event) => setLimits({ ...limits, maxFileBytes: Number(event.target.value) })}
          />
        </label>
        <label>
          Max audio bytes
          <input
            type="number"
            value={limits.maxAudioBytes}
            onChange={(event) => setLimits({ ...limits, maxAudioBytes: Number(event.target.value) })}
          />
        </label>
        <label>
          Max audio seconds
          <input
            type="number"
            value={limits.maxAudioSeconds}
            onChange={(event) => setLimits({ ...limits, maxAudioSeconds: Number(event.target.value) })}
          />
        </label>
        <label>
          Max attachments per session
          <input
            type="number"
            value={limits.maxAttachmentsPerSession}
            onChange={(event) => setLimits({ ...limits, maxAttachmentsPerSession: Number(event.target.value) })}
          />
        </label>
        <label>
          Retention hours
          <input
            type="number"
            value={limits.retentionHours}
            onChange={(event) => setLimits({ ...limits, retentionHours: Number(event.target.value) })}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={limits.retainAudio}
            onChange={(event) => setLimits({ ...limits, retainAudio: event.target.checked })}
          />
          Retain recordings after transcription
        </label>
        <button
          type="button"
          onClick={() => {
            void patchStorageLimits({
              expectedRevision: limits.revision,
              maxFileBytes: limits.maxFileBytes,
              maxAudioBytes: limits.maxAudioBytes,
              maxAudioSeconds: limits.maxAudioSeconds,
              maxAttachmentsPerSession: limits.maxAttachmentsPerSession,
              retentionHours: limits.retentionHours,
              retainAudio: limits.retainAudio,
            })
              .then((next) => {
                setLimits(next);
                setError(null);
              })
              .catch(() => setError("Storage limits could not be saved."));
          }}
        >
          Save storage limits
        </button>
      </div>
      <div className="settings-card">
        <h3>Unused attachments</h3>
        <p>Unused files are not referenced by queued work, messages, workflow runs, or running transcription. Active references stay.</p>
        {unused.length === 0 ? <p>No unused attachments.</p> : null}
        {unused.length > 0 ? (
          <ul className="settings-list">
            {unused.map((attachment) => (
              <li key={attachment.id} className="settings-row">
                <div>
                  <strong>{attachment.displayName}</strong>
                  <p className="muted-copy">
                    {attachment.byteSize} bytes · {attachment.kind} · {attachment.retentionStatus}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    void deleteAttachment(attachment.id)
                      .then(() => reload())
                      .catch(() => setError("The unused attachment could not be deleted."));
                  }}
                >
                  Delete unused {attachment.displayName}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
