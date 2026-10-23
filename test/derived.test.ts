import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/util/decimal';
import { type Candle, emptyCandle } from '../src/candles/aggregator';
import { buildDerivedCandles, combineCandles } from '../src/candles/derived';
import { type BinanceKlineRow, candleFromBinance } from '../src/binance/source';

const T0 = 1_729_411_200_000; // minute aligned
const M = 60_000;
const d = (v: string) => new Decimal(v);
const candle = (open: number, o: string, h: string, l: string, c: string, extra: Partial<Candle> = {}): Candle => ({
  ...emptyCandle(open, d(o)),
  high: d(h),
  low: d(l),
  close: d(c),
  isFinal: true,
  ...extra,
});
const ohlc = (c: Candle) => [c.openTime - T0, ...[c.open, c.high, c.low, c.close].map(String)];

describe('combineCandles (OPZAUSDT = OPZALUNA x LUNAUSDT)', () => {
  it('multiplies OHLC component-wise and converts quote volume at the LUNA VWAP', () => {
    const opza = candle(T0, '0.0002', '0.0003', '0.0001', '0.00025', {
      volume: d('1000'), quoteVolume: d('0.2'), trades: 3, takerBuyBase: d('400'), takerBuyQuote: d('0.1'),
      firstTradeId: 7, lastTradeId: 9,
    });
    const luna = candle(T0, '0.04', '0.05', '0.03', '0.045', { volume: d('100'), quoteVolume: d('4.4') }); // VWAP 0.044
    const c = combineCandles(opza, luna);
    expect(ohlc(c)).toEqual([0, '0.000008', '0.000015', '0.000003', '0.00001125']);
    expect([c.volume, c.quoteVolume, c.takerBuyBase, c.takerBuyQuote].map(String)).toEqual(['1000', '0.0088', '400', '0.0044']);
    expect([c.trades, c.firstTradeId, c.lastTradeId, c.isFinal]).toEqual([3, 7, 9, true]);
  });

  it('uses the LUNA close for conversion when LUNA did not trade, and is final only if both are', () => {
    const opza = candle(T0, '1', '1', '1', '1', { quoteVolume: d('2'), isFinal: true });
    const luna = candle(T0, '0.05', '0.05', '0.05', '0.05', { isFinal: false });
    const c = combineCandles(opza, luna);
    expect([c.quoteVolume.toString(), c.isFinal]).toEqual(['0.1', false]);
  });
});

describe('buildDerivedCandles', () => {
  const opza = [0, 1, 2, 3].map((i) => candle(T0 + i * M, '2', '2', '2', '2'));

  it('carries the last LUNA close over minutes Binance did not report', () => {
    const luna = [candle(T0 + M, '0.5', '0.5', '0.5', '0.5'), candle(T0 + 3 * M, '0.25', '0.25', '0.25', '0.25')];
    const cs = buildDerivedCandles(opza, luna, T0, T0 + 4 * M, d('0.1'));
    expect(cs.map(ohlc)).toEqual([
      [0, '0.2', '0.2', '0.2', '0.2'], // previous LUNA close
      [M, '1', '1', '1', '1'],
      [2 * M, '1', '1', '1', '1'], // carried forward
      [3 * M, '0.5', '0.5', '0.5', '0.5'],
    ]);
    expect(cs.every((c) => c.isFinal)).toBe(true);
  });

  it('skips minutes before any LUNA price and outside the range', () => {
    const luna = [candle(T0 + 2 * M, '1', '1', '1', '1')];
    const cs = buildDerivedCandles(opza, luna, T0, T0 + 3 * M, null);
    expect(cs.map((c) => c.openTime - T0)).toEqual([2 * M]);
  });
});

describe('candleFromBinance', () => {
  const row: BinanceKlineRow = [T0, '0.0437', '0.0438', '0.0436', '0.0437', '1000', T0 + M - 1, '43.7', 12, '600', '26.22', '0'];

  it('maps a REST kline row and marks it final shortly after close', () => {
    const c = candleFromBinance(row, T0 + M + 1_998, 'live');
    expect([c.openTime, c.closeTime, ...[c.open, c.high, c.low, c.close, c.volume, c.quoteVolume].map(String)]).toEqual([
      T0, T0 + M - 1, '0.0437', '0.0438', '0.0436', '0.0437', '1000', '43.7',
    ]);
    expect([c.trades, c.takerBuyBase.toString(), c.takerBuyQuote.toString(), c.firstTradeId, c.isFinal]).toEqual([12, '600', '26.22', -1, false]);
    expect(candleFromBinance(row, T0 + M + 1_999, 'live').isFinal).toBe(true);
  });
});
