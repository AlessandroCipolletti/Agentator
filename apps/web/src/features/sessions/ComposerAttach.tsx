import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { FileText, X } from "lucide-react";
import {
  insertTranscriptAtCursor,
  type AttachmentListing,
  type AttachmentRecord,
  type SessionRecord,
  type WorkspaceData,
} from "@agentator/contracts";
import {
  attachLocalFile,
  cancelTranscription,
  createTranscription,
  deleteAttachment,
  retryTranscription,
  fetchAttachment,
  fetchLocalFileList,
  fetchStorageLimits,
  fetchTranscription,
  fetchWorkspace,
  requestAttachmentPreview,
  requestLocalFileList,
  uploadAttachment,
} from "../../api/client";

function pickMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = ["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
}

function extensionFor(mime: string): string {
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("mpeg")) return "mp3";
  return "webm";
}

function formatTimer(total: number): string {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export type ComposerAttachHandle = {
  attach: () => void;
  dictate: () => void;
};

export const ComposerAttach = forwardRef<
  ComposerAttachHandle,
  {
    session: SessionRecord;
    draft: string;
    setDraft: (value: string) => void;
    draftRevision: number;
    bumpDraftRevision: () => void;
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    disabled: boolean;
    attachmentId: string | null;
    onAttachmentChange: (id: string | null) => void;
    onRecordingChange?: (recording: boolean) => void;
  }
>(function ComposerAttach(
  { session, draft, setDraft, draftRevision, bumpDraftRevision, textareaRef, disabled, attachmentId, onAttachmentChange, onRecordingChange },
  ref,
) {
  const [attachment, setAttachment] = useState<AttachmentRecord | null>(null);
  const [listing, setListing] = useState<AttachmentListing | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [pendingJob, setPendingJob] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ transcript: string; start: number; end: number; revision: number } | null>(null);
  const [offlineHint, setOfflineHint] = useState(false);
  const [language, setLanguage] = useState<"auto" | "it" | "en">("auto");
  const [progress, setProgress] = useState<number | null>(null);
  const [retryJob, setRetryJob] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const cursorRef = useRef({ start: 0, end: 0, revision: 0 });
  const timerRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const onAttachmentChangeRef = useRef(onAttachmentChange);
  onAttachmentChangeRef.current = onAttachmentChange;

  useEffect(() => {
    onRecordingChange?.(recording);
  }, [onRecordingChange, recording]);

  useEffect(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    recorderRef.current?.stop();
    recorderRef.current = null;
    setRecording(false);
    setSeconds(0);
    setAttachment(null);
    setListing(null);
    setStatus(null);
    setError(null);
    setPendingJob(null);
    setConflict(null);
    setOfflineHint(false);
    setProgress(null);
    setRetryJob(null);
    onAttachmentChangeRef.current(null);
  }, [session.id]);

  useEffect(() => {
    if (attachmentId === null) setAttachment(null);
  }, [attachmentId]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      recorderRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    if (!pendingJob) return;
    const timer = window.setInterval(() => {
      void fetchTranscription(pendingJob)
        .then((job) => {
          if (job.sessionId !== session.id) return;
          if (job.status === "queued") {
            setStatus("Transcription is queued. The worker is offline or still claiming the job.");
            setOfflineHint(true);
            return;
          }
          if (job.status === "cancelled") {
            setPendingJob(null);
            setStatus("Transcription cancelled. The draft was not changed.");
            return;
          }
          if (job.status === "failed") {
            setPendingJob(null);
            setRetryJob(job.id);
            setError(job.error ?? "Transcription failed. You can retry or use keyboard dictation.");
            return;
          }
          if (job.status === "succeeded" && job.transcript) {
            const inserted = insertTranscriptAtCursor({
              draft,
              transcript: job.transcript,
              cursorStart: job.cursorStart,
              cursorEnd: job.cursorEnd,
              savedRevision: job.draftRevision,
              currentRevision: draftRevision,
            });
            if (inserted.conflict) {
              setConflict({
                transcript: job.transcript,
                start: job.cursorStart,
                end: job.cursorEnd,
                revision: job.draftRevision,
              });
            } else {
              setDraft(inserted.text);
              bumpDraftRevision();
              setStatus("Transcript inserted. Review and edit it before sending.");
            }
            setPendingJob(null);
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [pendingJob, session.id, draft, draftRevision, setDraft, bumpDraftRevision]);

  function refuseSecondFile(): boolean {
    if (!attachment) return false;
    setError("Native transport attaches one file. Remove the current attachment before adding another.");
    return true;
  }

  async function onUpload(file: File) {
    if (refuseSecondFile()) return;
    setError(null);
    setProgress(0);
    setStatus("Uploading…");
    try {
      const stored = await uploadAttachment(session.id, file, (ratio) => setProgress(ratio));
      setAttachment(stored);
      onAttachmentChange(stored.id);
      setProgress(null);
      setStatus(`${stored.displayName} · ${stored.byteSize} bytes · ${stored.retentionStatus}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Upload failed");
      setStatus(null);
      setProgress(null);
    }
  }

  async function openPicker() {
    if (refuseSecondFile()) return;
    setError(null);
    try {
      await requestLocalFileList(session.id);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        const next = await fetchLocalFileList(session.id);
        if (next.files.length > 0 || next.revision > 0) {
          setListing(next);
          return;
        }
      }
      setListing(await fetchLocalFileList(session.id));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Local file list is unavailable");
    }
  }

  async function chooseLocal(file: AttachmentListing["files"][number]) {
    if (refuseSecondFile()) return;
    try {
      const stored = await attachLocalFile({
        sessionId: session.id,
        rootId: file.rootId,
        relativePath: file.relativePath,
        displayName: file.displayName,
        byteSize: file.byteSize,
        contentHash: file.contentHash,
      });
      setAttachment(stored);
      onAttachmentChange(stored.id);
      setListing(null);
      setStatus(`${stored.displayName} · ${stored.byteSize} bytes · ${stored.relativePath ?? ""}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Local attach failed");
    }
  }

  async function previewPlan() {
    if (!attachment) return;
    try {
      await requestAttachmentPreview(attachment.id);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        const fresh = await fetchAttachment(attachment.id);
        if (fresh.preview) {
          setAttachment(fresh);
          return;
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Plan preview failed");
    }
  }

  async function startDictation() {
    setError(null);
    setOfflineHint(false);
    const area = textareaRef.current;
    cursorRef.current = {
      start: area?.selectionStart ?? draft.length,
      end: area?.selectionEnd ?? draft.length,
      revision: draftRevision,
    };
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Microphone capture is unavailable. Use the keyboard dictation key as a fallback.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
      };
      recorder.start();
      recorderRef.current = recorder;
      setRecording(true);
      setSeconds(0);
      const limits = await fetchStorageLimits().catch(() => null);
      const maxSeconds = limits?.maxAudioSeconds ?? 600;
      timerRef.current = window.setInterval(() => {
        setSeconds((current) => {
          if (current + 1 >= maxSeconds) {
            void stopDictation(false);
          }
          return current + 1;
        });
      }, 1000);
      setStatus("Recording. Keep this page active. iPhone may suspend recording if the app backgrounds.");
    } catch {
      setError("Microphone permission was denied. Allow the microphone, or use the keyboard dictation key.");
    }
  }

  async function stopDictation(cancelled: boolean) {
    const recorder = recorderRef.current;
    if (timerRef.current) window.clearInterval(timerRef.current);
    timerRef.current = null;
    setRecording(false);
    if (!recorder) return;
    await new Promise<void>((resolve) => {
      recorder.addEventListener("stop", () => resolve(), { once: true });
      if (recorder.state !== "inactive") recorder.stop();
      else resolve();
    });
    recorderRef.current = null;
    if (cancelled) {
      chunksRef.current = [];
      setStatus("Recording cancelled. Nothing was uploaded.");
      return;
    }
    const mime = recorder.mimeType || pickMime() || "audio/webm";
    const blob = new Blob(chunksRef.current, { type: mime });
    chunksRef.current = [];
    if (blob.size === 0) {
      setError("No audio was captured.");
      return;
    }
    try {
      const workspace: WorkspaceData = await fetchWorkspace();
      const file = new File([blob], `dictation.${extensionFor(mime)}`, { type: mime });
      setProgress(0);
      const stored = await uploadAttachment(session.id, file, (ratio) => setProgress(ratio));
      setProgress(null);
      const job = await createTranscription({
        sessionId: session.id,
        audioAttachmentId: stored.id,
        draftRevision: cursorRef.current.revision,
        cursorStart: cursorRef.current.start,
        cursorEnd: cursorRef.current.end,
        language,
      });
      setRetryJob(null);
      setPendingJob(job.id);
      if (workspace.worker?.reachability !== "online") {
        setOfflineHint(true);
        setStatus("Transcription is queued until the worker is online. You can also use keyboard dictation.");
      } else {
        setStatus("Transcribing locally on the Mac. Audio is not sent to the coding agent.");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Dictation upload failed");
    }
  }

  function applyConflict(mode: "insert" | "append") {
    if (!conflict) return;
    const inserted = insertTranscriptAtCursor({
      draft,
      transcript: conflict.transcript,
      cursorStart: conflict.start,
      cursorEnd: conflict.end,
      savedRevision: conflict.revision,
      currentRevision: draftRevision,
      mode,
    });
    setDraft(inserted.text);
    bumpDraftRevision();
    setConflict(null);
    setStatus("Transcript inserted. Review and edit it before sending.");
  }

  useImperativeHandle(ref, () => ({
    attach: () => {
      if (disabled) return;
      if (refuseSecondFile()) return;
      fileRef.current?.click();
    },
    dictate: () => {
      if (disabled || recording) return;
      void startDictation();
    },
  }));

  return (
    <div className="composer-extras">
      <input
        ref={fileRef}
        type="file"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void onUpload(file);
          event.target.value = "";
        }}
      />
      {attachment ? (
        <div className="attachment-chip-row">
          <span className="attachment-chip">
            <FileText aria-hidden="true" />
            {attachment.displayName}
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${attachment.displayName}`}
              onClick={() => {
                void deleteAttachment(attachment.id).then(() => {
                  setAttachment(null);
                  onAttachmentChange(null);
                  setStatus(null);
                });
              }}
            >
              <X aria-hidden="true" />
            </button>
          </span>
          <span className="muted-copy">
            Attached {attachment.displayName} · {attachment.byteSize} bytes · {attachment.retentionStatus}
            {attachment.relativePath ? ` · ${attachment.relativePath}` : ""}
          </span>
          {attachment.displayName.endsWith(".plan.md") || attachment.kind === "plan_artifact" ? (
            <button type="button" onClick={() => void previewPlan()}>
              Preview plan
            </button>
          ) : null}
        </div>
      ) : null}
      {recording ? (
        <div className="dictation-bar" role="status">
          <span className="dictation-live">
            <span className="dictation-dot" aria-hidden="true" />
            Recording {formatTimer(seconds)}
          </span>
          <div className="row">
            <button type="button" onClick={() => void stopDictation(true)}>
              Cancel recording
            </button>
            <button type="button" className="btn-primary" onClick={() => void stopDictation(false)}>
              Stop & transcribe
            </button>
          </div>
        </div>
      ) : null}
      <details className="composer-extra-actions">
        <summary>More attach and dictation options</summary>
        <div className="row">
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            if (refuseSecondFile()) return;
            fileRef.current?.click();
          }}
        >
          Attach
        </button>
        <button type="button" disabled={disabled} onClick={() => void openPicker()}>
          Attach local file
        </button>
        <label>
          Dictation language
          <select value={language} onChange={(event) => setLanguage(event.target.value as "auto" | "it" | "en")} disabled={disabled || recording}>
            <option value="auto">Auto</option>
            <option value="it">Italian</option>
            <option value="en">English</option>
          </select>
        </label>
        {!recording ? (
          <button type="button" disabled={disabled} onClick={() => void startDictation()}>
            Dictate
          </button>
        ) : (
          <>
            <button type="button" onClick={() => void stopDictation(false)}>
              Stop recording ({seconds}s)
            </button>
            <button type="button" onClick={() => void stopDictation(true)}>
              Cancel recording
            </button>
          </>
        )}
        {pendingJob ? (
          <button
            type="button"
            onClick={() => {
              void cancelTranscription(pendingJob).then(() => {
                setPendingJob(null);
                setStatus("Transcription cancelled. The draft was not changed.");
              });
            }}
          >
            Cancel transcription
          </button>
        ) : null}
        {retryJob ? (
          <button
            type="button"
            onClick={() => {
              void retryTranscription(retryJob).then((job) => {
                setRetryJob(null);
                setError(null);
                setPendingJob(job.id);
                setStatus("Retrying local transcription. Audio is not sent to the coding agent.");
              }).catch((caught) => {
                setError(caught instanceof Error ? caught.message : "Retry failed");
              });
            }}
          >
            Retry transcription
          </button>
        ) : null}
        </div>
      </details>
      {progress !== null ? <p>Upload progress: {Math.round(progress * 100)}%</p> : null}
      {attachment?.preview ? (
        <pre aria-label="Plan preview">{attachment.preview}</pre>
      ) : null}
      {listing ? (
        <ul className="local-file-list">
          {listing.files.map((file) => (
            <li key={`${file.rootId}:${file.relativePath}`}>
              <button type="button" onClick={() => void chooseLocal(file)}>
                {file.displayName} · {file.relativePath} · {file.byteSize} bytes
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {conflict ? (
        <div role="alertdialog">
          <p>The draft changed while transcription ran. Insert at the saved cursor or append?</p>
          <button type="button" onClick={() => applyConflict("insert")}>
            Insert at saved cursor
          </button>
          <button type="button" onClick={() => applyConflict("append")}>
            Append
          </button>
        </div>
      ) : null}
      {offlineHint ? <p>Worker offline: transcription stays pending. Keyboard dictation is available as a fallback. Nothing is sent automatically.</p> : null}
      {status ? <p>{status}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
});

export function attachedId(attachment: AttachmentRecord | null): string[] {
  return attachment ? [attachment.id] : [];
}
