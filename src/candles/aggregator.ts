import { Decimal, ZERO, maxD, minD } from '../util/decimal';
import { MINUTE_MS, floorMinute } from '../util/time';

/** live: built by the live feed; rebuild: recomputed from source data; align: flat filler for a minute the source never reported. */
export type CandleSource = 'live' | 'rebuild' | 'align';

export interface Candle {
  openTime: number;
  closeTime: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  /** Base (OPZA) volume. */
  volume: Decimal;
  /** Quote (LUNA) volume. */
  quoteVolume: Decimal;
  trades: number;
  takerBuyBase: Decimal;
  takerBuyQuote: Decimal;
  /** -1 when the candle has no trades (Binance convention). */
  firstTradeId: number;
  lastTradeId: number;
  isFinal: boolean;
  source: CandleSource;
}

/** Minimal trade shape the aggregator needs. */
export interface AggTrade {
  tradeId: number;
  timeMs: number;
  price: Decimal;
  baseQty: Decimal;
  quoteQty: Decimal;
  isBuy: boolean;
}

/** A candle with no trades: o=h=l=c=price, zero volume (what Binance emits for a quiet minute). */
export function emptyCandle(openTime: number, price: Decimal, source: CandleSource = 'live'): Candle {
  return {
    openTime,
    closeTime: openTime + MINUTE_MS - 1,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: ZERO,
    quoteVolume: ZERO,
    trades: 0,
    takerBuyBase: ZERO,
    takerBuyQuote: ZERO,
    firstTradeId: -1,
    lastTradeId: -1,
    isFinal: false,
    source,
  };
}

/** Fold one trade into a candle (mutates and returns it). Trades must be applied in chain order. */
export function applyTrade(c: Candle, t: AggTrade): Candle {
  if (floorMinute(t.timeMs) !== c.openTime) {
    throw new Error(`trade at ${t.timeMs} does not belong to candle ${c.openTime}`);
  }
  if (c.trades === 0) {
    c.open = t.price;
    c.high = t.price;
    c.low = t.price;
    c.firstTradeId = t.tradeId;
  } else {
    c.high = maxD(c.high, t.price);
    c.low = minD(c.low, t.price);
  }
  c.close = t.price;
  c.lastTradeId = t.tradeId;
  c.trades += 1;
  c.volume = c.volume.plus(t.baseQty);
  c.quoteVolume = c.quoteVolume.plus(t.quoteQty);
  if (t.isBuy) {
    c.takerBuyBase = c.takerBuyBase.plus(t.baseQty);
    c.takerBuyQuote = c.takerBuyQuote.plus(t.quoteQty);
  }
  return c;
}

export function cloneCandle(c: Candle): Candle {
  return { ...c };
}

/**
 * Deterministically build final candles for [fromOpen, toOpenExclusive) from
 * trades sorted in chain order. Minutes without trades become empty candles
 * at the previous close. Minutes before the first known price are skipped.
 */
export function buildCandles(
  trades: AggTrade[],
  fromOpen: number,
  toOpenExclusive: number,
  prevClose: Decimal | null,
  source: CandleSource = 'rebuild',
): Candle[] {
  if (fromOpen % MINUTE_MS !== 0 || toOpenExclusive % MINUTE_MS !== 0) {
    throw new Error('buildCandles: bounds must be minute aligned');
  }
  const out: Candle[] = [];
  let last = prevClose;
  let i = 0;
  // skip trades before the range
  while (i < trades.length && trades[i].timeMs < fromOpen) i++;
  for (let open = fromOpen; open < toOpenExclusive; open += MINUTE_MS) {
    let c: Candle | null = null;
    while (i < trades.length && floorMinute(trades[i].timeMs) === open) {
      c ??= emptyCandle(open, trades[i].price, source);
      applyTrade(c, trades[i]);
      i++;
    }
    if (!c) {
      if (last === null) continue;
      c = emptyCandle(open, last, source);
    }
    c.isFinal = true;
    last = c.close;
    out.push(c);
  }
  return out;
}
