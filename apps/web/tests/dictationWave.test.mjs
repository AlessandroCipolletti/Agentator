import assert from "node:assert/strict";
import test from "node:test";
import {
  DICTATION_BAR_MAX_RATIO,
  DICTATION_BAR_STEP,
  DICTATION_WINDOW_MS,
  dictationBarHeight,
  dictationMaxBars,
  dictationSampleIntervalMs,
  dictationSampleX,
} from "../src/features/sessions/dictationWave.ts";

test("dictation waveform slides continuously and fills the width over about 40 seconds", () => {
  const width = 800;
  assert.equal(DICTATION_WINDOW_MS, 40_000);
  assert.equal(DICTATION_BAR_STEP, 4);
  assert.equal(dictationMaxBars(width), 200);
  assert.equal(dictationSampleIntervalMs(width), 200);

  const startX = dictationSampleX(width, 0, 0);
  const afterOneSecond = dictationSampleX(width, 1_000, 0);
  const afterFortySeconds = dictationSampleX(width, DICTATION_WINDOW_MS, 0);
  assert.ok(startX > width - DICTATION_BAR_STEP);
  assert.equal(startX - afterOneSecond, width / 40);
  assert.ok(afterOneSecond > width * 0.9);
  assert.ok(afterFortySeconds < DICTATION_BAR_STEP);

  const laterX = dictationSampleX(width, 1_016, 0);
  assert.ok(afterOneSecond - laterX > 0);
  assert.ok(afterOneSecond - laterX < 1);

  assert.equal(DICTATION_BAR_MAX_RATIO, 0.4);
  assert.ok(dictationBarHeight(1, 72) <= 72 * 0.4);
  assert.ok(dictationBarHeight(1, 72) < 40);
  assert.equal(dictationBarHeight(0.02, 72), 0);
});
