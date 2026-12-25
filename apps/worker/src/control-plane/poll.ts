export function nextPollDelayMs(options: {
  baseMs: number;
  idle: boolean;
  failing: boolean;
  failures: number;
  random?: () => number;
}): number {
  const random = options.random ?? Math.random;
  const jitter = Math.floor(random() * 250);
  if (options.failing) {
    const backoff = Math.min(15000, options.baseMs * 2 ** Math.min(options.failures, 4));
    return backoff + jitter;
  }
  if (options.idle) {
    return Math.min(15000, Math.max(options.baseMs, 5000)) + jitter;
  }
  return options.baseMs;
}

export function fenceIsCurrent(expected: number, presented: number): boolean {
  return expected === presented && expected > 0;
}

export function payloadHash(payload: unknown): string {
  return JSON.stringify(payload);
}
