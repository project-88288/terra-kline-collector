import { MINUTE_MS } from '../util/time';
import { type Candle, cloneCandle } from './aggregator';

const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Supported kline intervals (Binance names) and their length. 1m is stored; the rest are rolled up from it. */
export const INTERVAL_MS = {
  '1m': MINUTE_MS,
  '3m': 3 * MINUTE_MS,
  '5m': 5 * MINUTE_MS,
  '15m': 15 * MINUTE_MS,
  '1h': HOUR_MS,
  '4h': 4 * HOUR_MS,
  '1d': DAY_MS,
  '1w': 7 * DAY_MS,
} as const;

export type Interval = keyof typeof INTERVAL_MS;
export const INTERVALS = Object.keys(INTERVAL_MS) as Interval[];

export function isInterval(s: string): s is Interval {
  return Object.hasOwn(INTERVAL_MS, s);
}

/** Bucket offset from the epoch: Binance weeks open Monday 00:00 UTC (1970-01-05), everything else at 0. */
export function intervalOffset(interval: Interval): number {
  return interval === '1w' ? 4 * DAY_MS : 0;
}

/** Open time (UTC) of the `interval` candle containing `ms`. */
export function floorInterval(ms: number, interval: Interval): number {
  const size = INTERVAL_MS[interval];
  const off = intervalOffset(interval);
  return Math.floor((ms - off) / size) * size + off;
}

/** Combine two consecutive candles (`b` directly follows `a`) into one spanning both. */
export function mergeCandles(a: Candle, b: Candle): Candle {
  return {
    openTime: a.openTime,
    closeTime: b.closeTime,
    open: a.open,
    high: a.high.gt(b.high) ? a.high : b.high,
    low: a.low.lt(b.low) ? a.low : b.low,
    close: b.close,
    volume: a.volume.plus(b.volume),
    quoteVolume: a.quoteVolume.plus(b.quoteVolume),
    trades: a.trades + b.trades,
    takerBuyBase: a.takerBuyBase.plus(b.takerBuyBase),
    takerBuyQuote: a.takerBuyQuote.plus(b.takerBuyQuote),
    firstTradeId: a.firstTradeId === -1 ? b.firstTradeId : b.firstTradeId === -1 ? a.firstTradeId : Math.min(a.firstTradeId, b.firstTradeId),
    lastTradeId: Math.max(a.lastTradeId, b.lastTradeId),
    isFinal: b.isFinal,
    source: b.source,
  };
}

/** Loads the rollup of the stored 1m candles with open time in [fromOpen, toOpenExclusive), or null if none. */
export type RollupLoader = (interval: Interval, fromOpen: number, toOpenExclusive: number) => Promise<Candle | null>;

/**
 * Live candle for one higher interval, fed by every 1m kline the collector
 * emits (x=false updates and x=true closes, in order). Closed minutes of the
 * open bucket are folded into `closed`; the emitted candle is `closed` plus the
 * latest 1m snapshot. Minutes of the bucket that closed before this process
 * started are loaded once from the DB when the bucket is first seen.
 */
export class LiveIntervalCandle {
  private bucket: number | null = null;
  private closed: Candle | null = null;

  constructor(
    readonly interval: Interval,
    private readonly load: RollupLoader,
  ) {}

  /** Forget the open bucket so it is reloaded from the DB (after closed minutes were rebuilt). */
  invalidate(): void {
    this.bucket = null;
    this.closed = null;
  }

  async onMinute(m: Candle): Promise<Candle> {
    const size = INTERVAL_MS[this.interval];
    const open = floorInterval(m.openTime, this.interval);
    if (this.bucket !== open) {
      this.closed = m.openTime > open ? await this.load(this.interval, open, m.openTime) : null;
      this.bucket = open;
    }
    const out = this.closed ? mergeCandles(this.closed, m) : cloneCandle(m);
    out.openTime = open;
    out.closeTime = open + size - 1;
    out.isFinal = m.isFinal && m.openTime + MINUTE_MS === open + size;
    if (m.isFinal) this.closed = this.closed ? mergeCandles(this.closed, m) : cloneCandle(m);
    if (out.isFinal) this.invalidate();
    return out;
  }
}
