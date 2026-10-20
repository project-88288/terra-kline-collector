export const MINUTE_MS = 60_000;

/** UTC minute floor - Binance kline open time. */
export function floorMinute(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

/**
 * Parse an RFC3339 timestamp with up to nanosecond precision
 * ("2026-10-20T07:54:12.123456789Z") into epoch ms.
 */
export function parseChainTime(s: string): number {
  const trimmed = s.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) throw new Error(`Bad chain timestamp: ${s}`);
  return ms;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 20));
  return Math.round(exp / 2 + Math.random() * (exp / 2)); // "equal jitter"
}
