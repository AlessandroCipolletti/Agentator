import { stdin, stdout } from "node:process";

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ENABLE_BRACKETED_PASTE = "\u001b[?2004h";
const DISABLE_BRACKETED_PASTE = "\u001b[?2004l";

export type HiddenReadState = {
  value: string;
  pending: string;
  paste: boolean;
};

export function createHiddenReadState(): HiddenReadState {
  return { value: "", pending: "", paste: false };
}

function isPrintable(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 32 && code !== 127;
}

export function consumeHiddenChunk(
  state: HiddenReadState,
  chunk: string,
): { state: HiddenReadState; echo: string; done: boolean; cancelled: boolean } {
  let { value, pending, paste } = state;
  pending += chunk;
  let echo = "";

  while (pending.length > 0) {
    if (!paste && pending.startsWith(PASTE_START)) {
      pending = pending.slice(PASTE_START.length);
      paste = true;
      continue;
    }
    if (paste && pending.startsWith(PASTE_END)) {
      pending = pending.slice(PASTE_END.length);
      paste = false;
      continue;
    }
    if (pending.startsWith("\u001b") && !pending.startsWith(PASTE_START) && !pending.startsWith(PASTE_END)) {
      if (PASTE_START.startsWith(pending) || PASTE_END.startsWith(pending)) {
        break;
      }
      const end = pending.search(/[A-Za-z~]/);
      if (end === -1) break;
      pending = pending.slice(end + 1);
      continue;
    }

    const char = pending[0] ?? "";
    pending = pending.slice(1);

    if (!paste && (char === "\n" || char === "\r" || char === "\u0004")) {
      return { state: { value, pending: "", paste }, echo, done: true, cancelled: false };
    }
    if (char === "\u0003") {
      return { state: { value, pending: "", paste }, echo, done: false, cancelled: true };
    }
    if (!paste && (char === "\u007f" || char === "\b")) {
      if (value.length > 0) {
        value = value.slice(0, -1);
        echo += "\b \b";
      }
      continue;
    }
    if (paste && (char === "\n" || char === "\r")) {
      continue;
    }
    if (isPrintable(char) || (paste && char === "\t")) {
      value += char;
      echo += "*";
    }
  }

  return { state: { value, pending, paste }, echo, done: false, cancelled: false };
}

export async function readHiddenSecret(prompt: string): Promise<string> {
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "").trim();
  }
  stdout.write(prompt);
  stdout.write(ENABLE_BRACKETED_PASTE);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  let state = createHiddenReadState();
  return await new Promise((resolve, reject) => {
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write(DISABLE_BRACKETED_PASTE);
      stdout.write("\n");
    };
    const onData = (chunk: string) => {
      const next = consumeHiddenChunk(state, chunk);
      state = next.state;
      if (next.echo !== "") stdout.write(next.echo);
      if (next.cancelled) {
        finish();
        reject(new Error("cancelled"));
        return;
      }
      if (next.done) {
        finish();
        resolve(state.value.trim());
      }
    };
    stdin.on("data", onData);
  });
}
