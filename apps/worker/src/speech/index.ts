import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WHISPER_BIN = process.env.AGENTATOR_WHISPER_BIN || "/opt/homebrew/bin/whisper";
export const FFMPEG_BIN = process.env.AGENTATOR_FFMPEG_BIN || "/opt/homebrew/bin/ffmpeg";
export const WHISPER_MODEL = process.env.AGENTATOR_WHISPER_MODEL || "tiny";

export function describeSpeech(): string {
  return "Local Whisper transcription on this Mac. No external speech API is used by default.";
}

export function speechSetupError(): string | null {
  if (!existsSync(WHISPER_BIN)) {
    return "whisper_missing";
  }
  if (!existsSync(FFMPEG_BIN)) {
    return "ffmpeg_missing";
  }
  return null;
}

export function whisperModelCached(model = WHISPER_MODEL): boolean {
  const cache = join(homedir(), ".cache", "whisper");
  return existsSync(join(cache, `${model}.pt`)) || existsSync(join(cache, `${model}.en.pt`));
}

export function decodeToWav(inputPath: string, outputPath: string): void {
  const result = spawnSync(FFMPEG_BIN, ["-y", "-i", inputPath, "-ac", "1", "-ar", "16000", outputPath], {
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0 || !existsSync(outputPath)) {
    throw new Error("ffmpeg_decode_failed");
  }
}

export function transcribeLocal(options: {
  audioPath: string;
  language: string;
  workDir: string;
}): string {
  const setup = speechSetupError();
  if (setup) {
    throw new Error(setup);
  }
  mkdirSync(options.workDir, { recursive: true, mode: 0o700 });
  const wav = join(options.workDir, "audio.wav");
  decodeToWav(options.audioPath, wav);
  const args = [
    wav,
    "--model",
    WHISPER_MODEL,
    "--output_dir",
    options.workDir,
    "--output_format",
    "txt",
    "--fp16",
    "False",
  ];
  if (options.language === "it" || options.language === "en") {
    args.push("--language", options.language);
  }
  const result = spawnSync(WHISPER_BIN, args, {
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ""}` },
  });
  const txt = join(options.workDir, "audio.txt");
  if (result.status !== 0 || !existsSync(txt)) {
    throw new Error(result.stderr?.includes("download") ? "whisper_model_missing" : "whisper_failed");
  }
  const transcript = readFileSync(txt, "utf8").trim();
  rmSync(wav, { force: true });
  if (transcript === "") {
    throw new Error("empty_transcript");
  }
  return transcript.slice(0, 20000);
}
