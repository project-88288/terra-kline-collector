import { fmt } from '../util/decimal';
import type { Candle } from './aggregator';

export interface FormatOpts {
  symbol: string;
  interval: string;
  pricePrecision: number;
  qtyPrecision: number;
}

export interface BinanceKlineEvent {
  e: 'kline';
  E: number;
  s: string;
  k: {
    t: number;
    T: number;
    s: string;
    i: string;
    f: number;
    L: number;
    o: string;
    c: string;
    h: string;
    l: string;
    v: string;
    n: number;
    x: boolean;
    q: string;
    V: string;
    Q: string;
    B: string;
  };
}

/** Exactly the shape of a Binance `<symbol>@kline_<interval>` stream payload (same key order). */
export function toBinanceWs(c: Candle, o: FormatOpts, eventTime = Date.now()): BinanceKlineEvent {
  const p = (d: Candle['open']) => fmt(d, o.pricePrecision);
  const q = (d: Candle['open']) => fmt(d, o.qtyPrecision);
  return {
    e: 'kline',
    E: eventTime,
    s: o.symbol,
    k: {
      t: c.openTime,
      T: c.closeTime,
      s: o.symbol,
      i: o.interval,
      f: c.firstTradeId,
      L: c.lastTradeId,
      o: p(c.open),
      c: p(c.close),
      h: p(c.high),
      l: p(c.low),
      v: q(c.volume),
      n: c.trades,
      x: c.isFinal,
      q: q(c.quoteVolume),
      V: q(c.takerBuyBase),
      Q: q(c.takerBuyQuote),
      B: '0',
    },
  };
}

export type BinanceRestKline = [number, string, string, string, string, string, number, string, number, string, string, '0'];

/** Binance GET /api/v3/klines row. */
export function toBinanceRest(c: Candle, o: Pick<FormatOpts, 'pricePrecision' | 'qtyPrecision'>): BinanceRestKline {
  const p = (d: Candle['open']) => fmt(d, o.pricePrecision);
  const q = (d: Candle['open']) => fmt(d, o.qtyPrecision);
  return [
    c.openTime,
    p(c.open),
    p(c.high),
    p(c.low),
    p(c.close),
    q(c.volume),
    c.closeTime,
    q(c.quoteVolume),
    c.trades,
    q(c.takerBuyBase),
    q(c.takerBuyQuote),
    '0',
  ];
}
