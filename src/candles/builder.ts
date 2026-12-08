import type { Decimal } from '../util/decimal';
import { MINUTE_MS, floorMinute } from '../util/time';
import { type AggTrade, type Candle, applyTrade, cloneCandle, emptyCandle } from './aggregator';

export interface TradeResult {
  /** Candles closed (x=true) because this trade belongs to a later minute. */
  finalized: Candle[];
  /** Snapshot of the in-progress candle after the trade (x=false), or null if late. */
  updated: Candle | null;
  /** The trade belongs to a minute that was already closed. */
  late: boolean;
}

/**
 * Stateful live 1m candle builder.
 *
 * Trades are bucketed by *block time*. A minute is closed either when a trade
 * from a later minute arrives (blocks are delivered in order, so nothing older
 * can follow) or when `graceMs` has passed after the minute ended (to allow
 * the last block of the minute to arrive).
 */
export class LiveCandleBuilder {
  current: Candle | null = null;
  lastClose: Decimal | null = null;

  constructor(private readonly graceMs: number) {}

  /** Open minute containing (now - grace) if nothing is open yet. */
  seed(price: Decimal, nowMs: number): Candle | null {
    if (this.current) return null;
    this.lastClose ??= price;
    this.current = emptyCandle(floorMinute(nowMs - this.graceMs), this.lastClose);
    return cloneCandle(this.current);
  }

  /**
   * Previous close changed (late trade / backfill rebuilt history). If the
   * open candle has no trades yet it follows the new price.
   */
  resetPrevClose(price: Decimal): void {
    this.lastClose = price;
    if (this.current && this.current.trades === 0) {
      this.current = emptyCandle(this.current.openTime, price);
    }
  }

  addTrade(t: AggTrade): TradeResult {
    const minute = floorMinute(t.timeMs);
    if (!this.current) this.current = emptyCandle(minute, this.lastClose ?? t.price);
    if (minute < this.current.openTime) return { finalized: [], updated: null, late: true };
    const finalized = minute > this.current.openTime ? this.rollTo(minute) : [];
    applyTrade(this.current, t);
    return { finalized, updated: cloneCandle(this.current), late: false };
  }

  /**
   * Rebuild the open candle from all of its trades (chain order), e.g. after
   * a gap backfill stored swaps that precede ones already applied live.
   */
  replayCurrent(trades: AggTrade[]): Candle | null {
    if (!this.current) return null;
    const open = this.current.openTime;
    this.current = emptyCandle(open, this.lastClose ?? this.current.open);
    for (const t of trades) if (floorMinute(t.timeMs) === open) applyTrade(this.current, t);
    return cloneCandle(this.current);
  }

  /** Close every minute whose grace period has elapsed. */
  tick(nowMs: number): Candle[] {
    if (!this.current) return [];
    const target = floorMinute(nowMs - this.graceMs);
    return target > this.current.openTime ? this.rollTo(target) : [];
  }

  /** Final snapshot of the open candle (x=false). */
  snapshot(): Candle | null {
    return this.current ? cloneCandle(this.current) : null;
  }

  private rollTo(targetOpen: number): Candle[] {
    const out: Candle[] = [];
    const cur = this.current!;
    cur.isFinal = true;
    out.push(cloneCandle(cur));
    this.lastClose = cur.close;
    for (let o = cur.openTime + MINUTE_MS; o < targetOpen; o += MINUTE_MS) {
      const e = emptyCandle(o, this.lastClose);
      e.isFinal = true;
      out.push(e);
    }
    this.current = emptyCandle(targetOpen, this.lastClose);
    return out;
  }
}
