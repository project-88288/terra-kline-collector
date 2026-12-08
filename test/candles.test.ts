import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/util/decimal';
import { type AggTrade, type Candle, applyTrade, buildCandles, emptyCandle } from '../src/candles/aggregator';
import { rebuildRange } from '../src/collector/history';
import type { Repo } from '../src/db/repo';
import { LiveCandleBuilder } from '../src/candles/builder';
import { toBinanceRest, toBinanceWs } from '../src/candles/format';
import { floorMinute } from '../src/util/time';

const T0 = 1_729_411_200_000; // 2024-10-20T08:00:00Z, minute aligned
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

describe('floorMinute', () => {
  it('aligns to UTC minutes', () => {
    expect(floorMinute(T0 + 59_999)).toBe(T0);
    expect(floorMinute(T0 + 60_000)).toBe(T0 + M);
  });
});

describe('applyTrade', () => {
  it('builds OHLCV, trade ids and taker-buy volumes', () => {
    nextId = 100;
    const c = emptyCandle(T0, new Decimal('1'));
    applyTrade(c, tr(T0 + 1_000, '0.0001', '1000', true));
    applyTrade(c, tr(T0 + 2_000, '0.00025', '500', false));
    applyTrade(c, tr(T0 + 3_000, '0.000015', '200', true));
    applyTrade(c, tr(T0 + 59_999, '0.0002', '300', true));
    expect(c.open.toString()).toBe('0.0001'); // first trade, not prev close
    expect(c.high.toString()).toBe('0.00025');
    expect(c.low.toString()).toBe('0.000015');
    expect(c.close.toString()).toBe('0.0002');
    expect(c.volume.toString()).toBe('2000');
    expect(c.quoteVolume.toString()).toBe('0.288'); // 0.1 + 0.125 + 0.003 + 0.06
    expect(c.takerBuyBase.toString()).toBe('1500');
    expect(c.takerBuyQuote.toString()).toBe('0.163');
    expect([c.trades, c.firstTradeId, c.lastTradeId]).toEqual([4, 100, 103]);
  });

  it('rejects a trade from another minute', () => {
    expect(() => applyTrade(emptyCandle(T0, new Decimal(1)), tr(T0 + M, '1', '1', true))).toThrow();
  });
});

describe('buildCandles (rebuild path)', () => {
  it('fills empty minutes with previous close and volume 0', () => {
    const trades = [tr(T0 + 5_000, '2', '1', true), tr(T0 + 3 * M + 1, '3', '1', false)];
    const cs = buildCandles(trades, T0, T0 + 5 * M, new Decimal('1.5'));
    expect(cs.map((c) => [c.openTime - T0, c.open.toString(), c.close.toString(), c.trades, c.volume.toString()])).toEqual([
      [0, '2', '2', 1, '1'],
      [M, '2', '2', 0, '0'],
      [2 * M, '2', '2', 0, '0'],
      [3 * M, '3', '3', 1, '1'],
      [4 * M, '3', '3', 0, '0'],
    ]);
    expect(cs.every((c) => c.isFinal)).toBe(true);
    expect(cs[1].firstTradeId).toBe(-1);
    expect(cs[1].closeTime).toBe(T0 + 2 * M - 1);
  });

  it('skips minutes before any known price', () => {
    const cs = buildCandles([tr(T0 + 2 * M, '1', '1', true)], T0, T0 + 3 * M, null);
    expect(cs.map((c) => c.openTime)).toEqual([T0 + 2 * M]);
  });
});

describe('LiveCandleBuilder', () => {
  it('emits x=false updates and rolls over when a later-minute trade arrives', () => {
    const b = new LiveCandleBuilder(10_000);
    b.seed(new Decimal('1'), T0 + 15_000);
    const r1 = b.addTrade(tr(T0 + 20_000, '1.1', '2', true));
    expect(r1.finalized).toEqual([]);
    expect(r1.updated!.isFinal).toBe(false);
    expect(r1.updated!.close.toString()).toBe('1.1');

    const r2 = b.addTrade(tr(T0 + M + 1, '1.2', '1', false)); // minute rollover
    expect(r2.finalized).toHaveLength(1);
    expect(r2.finalized[0].isFinal).toBe(true);
    expect(r2.finalized[0].openTime).toBe(T0);
    expect(r2.updated!.openTime).toBe(T0 + M);
    expect(r2.updated!.open.toString()).toBe('1.2');
  });

  it('closes on the timer only after the grace period, producing empty candles for silent minutes', () => {
    const b = new LiveCandleBuilder(10_000);
    b.seed(new Decimal('5'), T0 + 30_000);
    expect(b.tick(T0 + M + 9_999)).toEqual([]); // still within grace
    const closed = b.tick(T0 + M + 10_000);
    expect(closed.map((c) => [c.openTime, c.isFinal])).toEqual([[T0, true]]);

    // service was busy for 3 minutes: two silent minutes are produced, all final
    const gap = b.tick(T0 + 4 * M + 10_000);
    expect(gap.map((c) => c.openTime - T0)).toEqual([M, 2 * M, 3 * M]);
    expect(gap.every((c) => c.trades === 0 && c.open.eq(5) && c.volume.isZero())).toBe(true);
    expect(b.current!.openTime).toBe(T0 + 4 * M);
  });

  it('flags trades for already-closed minutes as late', () => {
    const b = new LiveCandleBuilder(0);
    b.seed(new Decimal('1'), T0 + 2 * M);
    expect(b.addTrade(tr(T0 + M + 5, '9', '1', true)).late).toBe(true);
  });

  it('resetPrevClose re-prices an untouched open candle only', () => {
    const b = new LiveCandleBuilder(0);
    b.seed(new Decimal('1'), T0);
    b.resetPrevClose(new Decimal('2'));
    expect(b.current!.close.toString()).toBe('2');
    b.addTrade(tr(T0 + 1, '3', '1', true));
    b.resetPrevClose(new Decimal('4'));
    expect(b.current!.close.toString()).toBe('3');
  });
});

describe('Binance format', () => {
  const c = emptyCandle(T0, new Decimal('0.0001'));
  applyTrade(c, { tradeId: 100, timeMs: T0 + 1, price: new Decimal('0.0001'), baseQty: new Decimal('1000'), quoteQty: new Decimal('0.1'), isBuy: true });
  const opts = { symbol: 'OPZALUNA', interval: '1m', pricePrecision: 8, qtyPrecision: 8 };

  it('ws payload has exactly Binance keys, order and types', () => {
    const ev = toBinanceWs(c, opts, 1_729_411_200_123);
    expect(Object.keys(ev)).toEqual(['e', 'E', 's', 'k']);
    expect(Object.keys(ev.k)).toEqual(['t', 'T', 's', 'i', 'f', 'L', 'o', 'c', 'h', 'l', 'v', 'n', 'x', 'q', 'V', 'Q', 'B']);
    expect(ev).toEqual({
      e: 'kline',
      E: 1_729_411_200_123,
      s: 'OPZALUNA',
      k: {
        t: T0, T: T0 + 59_999, s: 'OPZALUNA', i: '1m', f: 100, L: 100,
        o: '0.00010000', c: '0.00010000', h: '0.00010000', l: '0.00010000',
        v: '1000.00000000', n: 1, x: false, q: '0.10000000',
        V: '1000.00000000', Q: '0.10000000', B: '0',
      },
    });
  });

  it('rest row matches /api/v3/klines array layout', () => {
    expect(toBinanceRest(c, opts)).toEqual([
      T0, '0.00010000', '0.00010000', '0.00010000', '0.00010000', '1000.00000000',
      T0 + 59_999, '0.10000000', 1, '1000.00000000', '0.10000000', '0',
    ]);
  });
});

describe('LiveCandleBuilder.replayCurrent', () => {
  it('rebuilds the open candle in chain order when earlier swaps arrive after later ones', () => {
    nextId = 500;
    const b = new LiveCandleBuilder(10_000);
    b.seed(new Decimal('1'), T0 + 10_000 + 5_000);
    const early = tr(T0 + 1_000, '2', '10', true); // found later by gap backfill
    const late = tr(T0 + 30_000, '3', '5', false); // seen live first
    b.addTrade(late);
    const c = b.replayCurrent([early, late])!;
    expect(c.openTime).toBe(T0);
    expect(c.open.toString()).toBe('2');
    expect(c.close.toString()).toBe('3');
    expect(c.trades).toBe(2);
    expect(c.volume.toString()).toBe('15');
    // the minute still closes on time afterwards
    const closed = b.tick(T0 + M + 10_000);
    expect(closed).toHaveLength(1);
    expect(closed[0].close.toString()).toBe('3');
    expect(b.current?.openTime).toBe(T0 + M);
  });
});

describe('rebuildRange seed', () => {
  const fakeRepo = (prev: Decimal | null, trades: AggTrade[]) => {
    const stored: Candle[] = [];
    const repo = {
      candleBefore: async () => (prev ? emptyCandle(T0 - M, prev) : null),
      swapsInRange: async () => trades,
      upsertCandles: async (c: Candle[]) => void stored.push(...c),
    } as unknown as Repo;
    return { repo, stored };
  };

  it('fills the minutes before the first swap from the seed price', async () => {
    const { repo, stored } = fakeRepo(null, [tr(T0 + 2 * M + 5, '3', '1', true)]);
    const last = await rebuildRange(repo, T0, T0 + 4 * M, new Decimal('2'));
    expect(stored.map((c) => c.close.toString())).toEqual(['2', '2', '3', '3']);
    expect(last?.toString()).toBe('3');
  });

  it('skips them without a seed, and prefers a stored earlier candle over the seed', async () => {
    const none = fakeRepo(null, [tr(T0 + 2 * M + 5, '3', '1', true)]);
    await rebuildRange(none.repo, T0, T0 + 4 * M);
    expect(none.stored.map((c) => c.openTime)).toEqual([T0 + 2 * M, T0 + 3 * M]);

    const prev = fakeRepo(new Decimal('1'), []);
    await rebuildRange(prev.repo, T0, T0 + 2 * M, new Decimal('2'));
    expect(prev.stored.map((c) => c.close.toString())).toEqual(['1', '1']);
  });
});
