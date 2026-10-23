import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/util/decimal';
import { type AggTrade, type Candle, applyTrade, cloneCandle, emptyCandle } from '../src/candles/aggregator';
import { INTERVALS, LiveIntervalCandle, floorInterval, isInterval, mergeCandles } from '../src/candles/intervals';
import { toBinanceWs } from '../src/candles/format';

const T0 = 1_729_411_200_000; // 2024-10-20T08:00:00Z (a Sunday)
const M = 60_000;
let nextId = 1;
const tr = (timeMs: number, price: string, base: string, isBuy: boolean): AggTrade => ({
  tradeId: nextId++,
  timeMs,
  price: new Decimal(price),
  baseQty: new Decimal(base),
  quoteQty: new Decimal(price).times(base),
  isBuy,
});
const minute = (open: number, prev: string, trades: Array<[string, string, boolean]>, isFinal = true): Candle => {
  const c = emptyCandle(open, new Decimal(prev));
  trades.forEach(([p, q, buy], i) => applyTrade(c, tr(open + i + 1, p, q, buy)));
  c.isFinal = isFinal;
  return c;
};

describe('intervals', () => {
  it('accepts exactly the supported Binance interval names', () => {
    expect(INTERVALS).toEqual(['1m', '3m', '5m', '15m', '1h', '4h', '1d', '1w']);
    expect(['1m', '1w'].every(isInterval)).toBe(true);
    expect(['2m', '1M', '1W', 'toString', ''].some(isInterval)).toBe(false);
  });

  it('aligns buckets to UTC, weeks to Monday 00:00', () => {
    const t = Date.parse('2024-10-20T09:47:31Z');
    expect(new Date(floorInterval(t, '3m')).toISOString()).toBe('2024-10-20T09:45:00.000Z');
    expect(new Date(floorInterval(t, '15m')).toISOString()).toBe('2024-10-20T09:45:00.000Z');
    expect(new Date(floorInterval(t, '4h')).toISOString()).toBe('2024-10-20T08:00:00.000Z');
    expect(new Date(floorInterval(t, '1d')).toISOString()).toBe('2024-10-20T00:00:00.000Z');
    expect(new Date(floorInterval(t, '1w')).toISOString()).toBe('2024-10-14T00:00:00.000Z');
    expect(floorInterval(Date.parse('2024-10-21T00:00:00Z'), '1w')).toBe(Date.parse('2024-10-21T00:00:00Z'));
  });
});

describe('mergeCandles', () => {
  it('combines OHLCV, taker volumes and trade ids', () => {
    nextId = 10;
    const a = minute(T0, '1', [['2', '1', true], ['5', '1', false]]);
    const empty = minute(T0 + M, a.close.toString(), []);
    const b = minute(T0 + 2 * M, '5', [['0.5', '2', true]], false);
    const c = mergeCandles(mergeCandles(a, empty), b);
    expect([c.open, c.high, c.low, c.close].map(String)).toEqual(['2', '5', '0.5', '0.5']);
    expect([c.volume, c.quoteVolume, c.takerBuyBase, c.takerBuyQuote].map(String)).toEqual(['4', '8', '3', '3']);
    expect([c.trades, c.firstTradeId, c.lastTradeId, c.openTime, c.closeTime, c.isFinal]).toEqual([
      3, 10, 12, T0, T0 + 3 * M - 1, false,
    ]);
  });
});

describe('LiveIntervalCandle', () => {
  const noHistory = async () => null;

  it('accumulates closed minutes, emits x=false updates and closes on the last minute', async () => {
    const r = new LiveIntervalCandle('3m', noHistory);
    const open = floorInterval(T0, '3m');
    const m0 = minute(open, '1', [['2', '1', true]]);
    expect((await r.onMinute(m0)).isFinal).toBe(false);

    const m1live = minute(open + M, '2', [['9', '1', true]], false);
    let out = await r.onMinute(m1live);
    expect([out.openTime, out.closeTime, out.high.toString(), out.trades, out.isFinal]).toEqual([open, open + 3 * M - 1, '9', 2, false]);

    // repeated x=false snapshots of the same minute must not double count
    out = await r.onMinute(m1live);
    expect(out.trades).toBe(2);

    await r.onMinute(minute(open + M, '2', [['9', '1', true]]));
    out = await r.onMinute(minute(open + 2 * M, '9', [['3', '1', false]]));
    expect([out.open, out.high, out.close, out.volume].map(String)).toEqual(['2', '9', '3', '3']);
    expect(out.isFinal).toBe(true);

    // next bucket starts fresh
    out = await r.onMinute(minute(open + 3 * M, '3', [], false));
    expect([out.openTime, out.trades, out.open.toString()]).toEqual([open + 3 * M, 0, '3']);
  });

  it('loads minutes that closed before it started from the DB', async () => {
    const open = floorInterval(T0, '1h');
    const stored = mergeCandles(minute(open, '1', [['4', '10', true]]), minute(open + M, '4', [], true));
    const calls: number[][] = [];
    const r = new LiveIntervalCandle('1h', async (_i, from, to) => {
      calls.push([from, to]);
      return cloneCandle(stored);
    });
    const out = await r.onMinute(minute(open + 2 * M, '4', [['6', '1', false]], false));
    expect(calls).toEqual([[open, open + 2 * M]]);
    expect([out.open, out.high, out.close, out.volume].map(String)).toEqual(['4', '6', '6', '11']);
    await r.onMinute(minute(open + 2 * M, '4', [['6', '1', false]], false));
    expect(calls).toHaveLength(1); // loaded once per bucket
  });

  it('formats with the stream interval', async () => {
    const r = new LiveIntervalCandle('1w', noHistory);
    const out = await r.onMinute(minute(T0, '1', [], false));
    const ev = toBinanceWs(out, { symbol: 'OPZALUNA', interval: '1w', pricePrecision: 8, qtyPrecision: 8 });
    expect([ev.k.i, ev.k.t, ev.k.T]).toEqual(['1w', Date.parse('2024-10-14T00:00:00Z'), Date.parse('2024-10-21T00:00:00Z') - 1]);
  });
});
