export function caretAfterPaste(
  value: string,
  start: number,
  end: number,
  pasted: string,
): { text: string; caret: number } {
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  return {
    text: `${value.slice(0, from)}${pasted}${value.slice(to)}`,
    caret: from + pasted.length,
  };
}
