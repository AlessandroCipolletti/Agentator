import assert from "node:assert/strict";
import test from "node:test";
import { consumeHiddenChunk, createHiddenReadState } from "../dist/credentials/hidden.js";

test("hidden input accepts a bracketed paste and submits on Enter", () => {
  let state = createHiddenReadState();
  const pasted = consumeHiddenChunk(state, "\u001b[200~gb_pasted_key_99zz\u001b[201~");
  assert.equal(pasted.done, false);
  assert.equal(pasted.state.value, "gb_pasted_key_99zz");
  assert.equal(pasted.echo, "*".repeat("gb_pasted_key_99zz".length));
  assert.equal(pasted.echo.includes("gb_pasted_key_99zz"), false);
  state = pasted.state;
  const submitted = consumeHiddenChunk(state, "\r");
  assert.equal(submitted.done, true);
  assert.equal(submitted.state.value, "gb_pasted_key_99zz");
});

test("hidden input ignores paste markers split across chunks", () => {
  let state = createHiddenReadState();
  state = consumeHiddenChunk(state, "\u001b[20").state;
  const pasted = consumeHiddenChunk(state, "0~gb_split_key_11aa\u001b[201~");
  assert.equal(pasted.state.value, "gb_split_key_11aa");
});
