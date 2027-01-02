import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { FileText, X } from "lucide-react";
import {
  insertTranscriptAtCursor,
  type AttachmentRecord,
  type SessionRecord,
} from "@agentator/contracts";
import {
  createTranscription,
  deleteAttachment,
  fetchAttachment,
  fetchStorageLimits,
  fetchTranscription,
  fetchWorkspace,
  requestAttachmentPreview,
  uploadAttachment,
} from "../../api/client";
import {
  DICTATION_BAR_STEP,
  DICTATION_BAR_WIDTH,
  DICTATION_SILENCE_LEVEL,
  DICTATION_WINDOW_MS,
  dictationBarHeight,
  dictationLevel,
  dictationSampleIntervalMs,
  dictationSampleX,
  type DictationSample,
} from "./dictationWave";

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

function DictationWaveform({ stream }: { stream: MediaStream }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const audio = new AudioContext();
    void audio.resume();
    const source = audio.createMediaStreamSource(stream);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const history: DictationSample[] = [];
    const startedAt = performance.now();
    let nextSampleAt = startedAt;
    let slotPeak = 0;
    let frame = 0;

    const draw = () => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (let index = 0; index < samples.length; index += 1) {
        const value = ((samples[index] ?? 128) - 128) / 128;
        sum += value * value;
      }
      const now = performance.now();
      slotPeak = Math.max(slotPeak, dictationLevel(Math.sqrt(sum / samples.length)));

      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const ratio = window.devicePixelRatio || 1;
      const pixelWidth = Math.max(1, Math.floor(width * ratio));
      const pixelHeight = Math.max(1, Math.floor(height * ratio));
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }

      if (width <= 0) {
        frame = window.requestAnimationFrame(draw);
        return;
      }
      const interval = dictationSampleIntervalMs(width);
      if (nextSampleAt - now > interval * 2) nextSampleAt = now;
      if (now >= nextSampleAt) {
        history.push({ at: now, level: slotPeak });
        slotPeak = 0;
        nextSampleAt += interval;
        while (nextSampleAt <= now) nextSampleAt += interval;
      }
      const keepAfter = now - DICTATION_WINDOW_MS - interval;
      while (history.length > 0 && (history[0]?.at ?? now) < keepAfter) history.shift();

      const context = canvas.getContext("2d");
      if (context) {
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        context.clearRect(0, 0, width, height);
        const mid = height / 2;
        context.fillStyle = "#e9eced";
        for (const sample of history) {
          const x = dictationSampleX(width, now, sample.at);
          if (x < -DICTATION_BAR_STEP || x > width + DICTATION_BAR_STEP) continue;
          if (sample.level < DICTATION_SILENCE_LEVEL) {
            context.beginPath();
            context.arc(x, mid, 1.3, 0, Math.PI * 2);
            context.fill();
            continue;
          }
          const bar = dictationBarHeight(sample.level, height);
          context.fillRect(x - DICTATION_BAR_WIDTH / 2, mid - bar / 2, DICTATION_BAR_WIDTH, bar);
        }
      }
      frame = window.requestAnimationFrame(draw);
    };

    frame = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(frame);
      source.disconnect();
      void audio.close();
    };
  }, [stream]);

  return (
    <div className="dictation-wave" role="status" aria-label="Recording">
      <canvas ref={canvasRef} />
    </div>
  );
}

export type ComposerAttachHandle = {
  attach: () => void;
  dictate: () => void;
  stop: () => void;
};

export const ComposerAttach = forwardRef<
  ComposerAttachHandle,
  {
    session: SessionRecord | null;
    draft: string;
    setDraft: (value: string) => void;
    draftRevision: number;
    bumpDraftRevision: () => void;
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    disabled: boolean;
    attachmentId: string | null;
    onAttachmentChange: (id: string | null) => void;
    onRecordingChange?: (recording: boolean) => void;
    onTranscribingChange?: (transcribing: boolean) => void;
  }
>(function ComposerAttach(
  {
    session,
    draft,
    setDraft,
    draftRevision,
    bumpDraftRevision,
    textareaRef,
    disabled,
    attachmentId,
    onAttachmentChange,
    onRecordingChange,
    onTranscribingChange,
  },
  ref,
) {
  const [attachment, setAttachment] = useState<AttachmentRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [mediaStream, setMediaStream] = useState<MediaStream | null>(null);
  const [pendingJob, setPendingJob] = useState<string | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const onAttachmentChangeRef = useRef(onAttachmentChange);
  onAttachmentChangeRef.current = onAttachmentChange;

  useEffect(() => {
    onRecordingChange?.(recording);
  }, [onRecordingChange, recording]);

  useEffect(() => {
    onTranscribingChange?.(pendingJob !== null);
  }, [onTranscribingChange, pendingJob]);

  useEffect(() => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    recorderRef.current?.stop();
    recorderRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setMediaStream(null);
    setRecording(false);
    setAttachment(null);
    setError(null);
    setPendingJob(null);
    onAttachmentChangeRef.current(null);
  }, [session?.id]);

  useEffect(() => {
    if (attachmentId === null) setAttachment(null);
  }, [attachmentId]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      recorderRef.current?.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    if (!pendingJob) return;
    const timer = window.setInterval(() => {
      void fetchTranscription(pendingJob)
        .then((job) => {
          if ((job.sessionId ?? null) !== (session?.id ?? null)) return;
          if (job.status === "queued" || job.status === "running") return;
          if (job.status === "cancelled") {
            setPendingJob(null);
            return;
          }
          if (job.status === "failed") {
            setPendingJob(null);
            setError(job.error ?? "Transcription failed.");
            return;
          }
          if (job.status === "succeeded" && job.transcript) {
            const area = textareaRef.current;
            const focused = area !== null && document.activeElement === area;
            const inserted = insertTranscriptAtCursor({
              draft,
              transcript: job.transcript,
              cursorStart: focused ? area.selectionStart : draft.length,
              cursorEnd: focused ? area.selectionEnd : draft.length,
              savedRevision: draftRevision,
              currentRevision: draftRevision,
              mode: focused ? undefined : "append",
            });
            setDraft(inserted.text);
            bumpDraftRevision();
            setError(null);
            setPendingJob(null);
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [pendingJob, session?.id, draft, draftRevision, setDraft, bumpDraftRevision, textareaRef]);

  function refuseSecondFile(): boolean {
    if (!attachment) return false;
    setError("Native transport attaches one file. Remove the current attachment before adding another.");
    return true;
  }

  async function onUpload(file: File) {
    if (refuseSecondFile()) return;
    setError(null);
    try {
      const stored = await uploadAttachment(session?.id ?? null, file);
      setAttachment(stored);
      onAttachmentChange(stored.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Upload failed");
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
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Microphone capture is unavailable.");
      return;
    }
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = pickMime();
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        stream?.getTracks().forEach((track) => track.stop());
      };
      recorder.start();
      recorderRef.current = recorder;
      streamRef.current = stream;
      setMediaStream(stream);
      setRecording(true);
      const limits = await fetchStorageLimits().catch(() => null);
      const maxSeconds = limits?.maxAudioSeconds ?? 600;
      let elapsed = 0;
      timerRef.current = window.setInterval(() => {
        elapsed += 1;
        if (elapsed >= maxSeconds) void stopDictation();
      }, 1000);
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      setError("Microphone permission was denied.");
    }
  }

  async function stopDictation() {
    const recorder = recorderRef.current;
    if (timerRef.current) window.clearInterval(timerRef.current);
    timerRef.current = null;
    setRecording(false);
    setMediaStream(null);
    if (!recorder) return;
    await new Promise<void>((resolve) => {
      recorder.addEventListener("stop", () => resolve(), { once: true });
      if (recorder.state !== "inactive") recorder.stop();
      else resolve();
    });
    recorderRef.current = null;
    streamRef.current = null;
    const mime = recorder.mimeType || pickMime() || "audio/webm";
    const blob = new Blob(chunksRef.current, { type: mime });
    chunksRef.current = [];
    if (blob.size === 0) {
      setError("No audio was captured.");
      return;
    }
    try {
      await fetchWorkspace().catch(() => null);
      const file = new File([blob], `dictation.${extensionFor(mime)}`, { type: mime });
      const stored = await uploadAttachment(session?.id ?? null, file);
      const area = textareaRef.current;
      const focused = area !== null && document.activeElement === area;
      const job = await createTranscription({
        sessionId: session?.id ?? "",
        audioAttachmentId: stored.id,
        draftRevision,
        cursorStart: focused && area ? area.selectionStart : draft.length,
        cursorEnd: focused && area ? area.selectionEnd : draft.length,
        language: "auto",
      });
      setPendingJob(job.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Dictation upload failed");
    }
  }

  useImperativeHandle(ref, () => ({
    attach: () => {
      if (disabled) return;
      if (refuseSecondFile()) return;
      fileRef.current?.click();
    },
    dictate: () => {
      if (disabled || recording || pendingJob) return;
      void startDictation();
    },
    stop: () => {
      if (!recording) return;
      void stopDictation();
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
                });
              }}
            >
              <X aria-hidden="true" />
            </button>
          </span>
          {attachment.displayName.endsWith(".plan.md") || attachment.kind === "plan_artifact" ? (
            <button type="button" onClick={() => void previewPlan()}>
              Preview plan
            </button>
          ) : null}
        </div>
      ) : null}
      {recording && mediaStream ? <DictationWaveform stream={mediaStream} /> : null}
      {attachment?.preview ? <pre aria-label="Plan preview">{attachment.preview}</pre> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
});

export function attachedId(attachment: AttachmentRecord | null): string[] {
  return attachment ? [attachment.id] : [];
}
