export const DICTATION_WINDOW_MS = 40_000;
export const DICTATION_BAR_WIDTH = 2;
export const DICTATION_BAR_GAP = 2;
export const DICTATION_BAR_STEP = DICTATION_BAR_WIDTH + DICTATION_BAR_GAP;
export const DICTATION_LEVEL_GAIN = 1.8;
export const DICTATION_BAR_MAX_RATIO = 0.4;
export const DICTATION_SILENCE_LEVEL = 0.07;

export type DictationSample = {
  at: number;
  level: number;
};

export function dictationMaxBars(width: number): number {
  return Math.max(1, Math.floor(width / DICTATION_BAR_STEP));
}

export function dictationSampleIntervalMs(width: number): number {
  return DICTATION_WINDOW_MS / dictationMaxBars(width);
}

export function dictationLevel(rms: number): number {
  return Math.min(1, rms * DICTATION_LEVEL_GAIN);
}

export function dictationSampleX(width: number, now: number, at: number): number {
  const age = Math.max(0, now - at);
  return width - DICTATION_BAR_STEP / 2 - (age / DICTATION_WINDOW_MS) * width;
}

export function dictationBarHeight(level: number, canvasHeight: number): number {
  if (level < DICTATION_SILENCE_LEVEL) return 0;
  const maxBar = Math.max(6, canvasHeight * DICTATION_BAR_MAX_RATIO);
  return Math.max(4, level * maxBar);
}
