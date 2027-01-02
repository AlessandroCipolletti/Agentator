import assert from "node:assert/strict";
import test from "node:test";
import { caretAfterPaste } from "../src/features/sessions/composerPaste.ts";

test("paste places the caret at the end of the inserted text", () => {
  assert.deepEqual(caretAfterPaste("", 0, 0, "hello"), { text: "hello", caret: 5 });
  assert.deepEqual(caretAfterPaste("ab", 2, 2, "XYZ"), { text: "abXYZ", caret: 5 });
  assert.deepEqual(caretAfterPaste("abcd", 1, 3, "XY"), { text: "aXYd", caret: 3 });
  assert.deepEqual(caretAfterPaste("keep", 4, 4, " more"), { text: "keep more", caret: 9 });
});
