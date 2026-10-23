import type { Decimal } from '../util/decimal';
import { type Candle, emptyCandle } from './aggregator';

/**
 * One minute of a symbol priced through two markets, e.g.
 * OPZA/USDT = OPZA/LUNA (chain) x LUNA/USDT (Binance).
 *
 * OHLC are multiplied component-wise (as in TradingView's symbol math), so
 * high/low bound the true cross price rather than trace it. Volume, trade
 * count and trade ids are the base market's; quote volumes are converted at
 * the quote market's VWAP for the minute (its close when it did not trade).
 * Final only when both minutes are.
 */
export function combineCandles(base: Candle, quote: Candle): Candle {
  const px = quote.volume.gt(0) ? quote.quoteVolume.div(quote.volume) : quote.close;
  return {
    openTime: base.openTime,
    closeTime: base.closeTime,
    open: base.open.times(quote.open),
    high: base.high.times(quote.high),
    low: base.low.times(quote.low),
    close: base.close.times(quote.close),
    volume: base.volume,
    quoteVolume: base.quoteVolume.times(px),
    trades: base.trades,
    takerBuyBase: base.takerBuyBase,
    takerBuyQuote: base.takerBuyQuote.times(px),
    firstTradeId: base.firstTradeId,
    lastTradeId: base.lastTradeId,
    isFinal: base.isFinal && quote.isFinal,
    source: base.source,
  };
}

/**
 * Derived candles for [fromOpen, toOpenExclusive) from both markets' 1m
 * candles (ascending). A minute missing on the quote market (exchange
 * downtime) takes the previous quote close as a flat final candle; minutes
 * without a base candle, or before any quote price, are skipped.
 */
export function buildDerivedCandles(
  baseCandles: Candle[],
  quoteCandles: Candle[],
  fromOpen: number,
  toOpenExclusive: number,
  prevQuoteClose: Decimal | null,
): Candle[] {
  let lastQuote = prevQuoteClose;
  let j = 0;
  const out: Candle[] = [];
  for (const b of baseCandles) {
    if (b.openTime < fromOpen || b.openTime >= toOpenExclusive) continue;
    let q: Candle | undefined;
    for (; j < quoteCandles.length && quoteCandles[j].openTime <= b.openTime; j++) {
      if (quoteCandles[j].openTime === b.openTime) q = quoteCandles[j];
      else lastQuote = quoteCandles[j].close;
    }
    if (!q) {
      if (lastQuote === null) continue;
      q = emptyCandle(b.openTime, lastQuote);
      q.isFinal = true;
    }
    lastQuote = q.close;
    out.push(combineCandles(b, q));
  }
  return out;
}
