import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/util/decimal';
import { coverage, findGaps, flatCandles, gapMinutes, incompleteBuckets, mergeGaps } from '../src/candles/align';
import type { Candle } from '../src/candles/aggregator';
import { emptyCandle } from '../src/candles/aggregator';
import { alignRange } from '../src/collector/align';
import type { Repo } from '../src/db/repo';
import { createLogger } from '../src/util/logger';

const M = 60_000;
const H = 60 * M;
const T0 = 1_729_411_200_000; // 2024-10-20 08:00 UTC, hour aligned

describe('findGaps', () => {
  it('finds leading, inner and trailing missing minutes', () => {
    const times = [T0 + M, T0 + 2 * M, T0 + 5 * M, T0 + 6 * M].map(Number);
    expect(findGaps(times, T0, T0 + 8 * M)).toEqual([
      { from: T0, to: T0 + M },
      { from: T0 + 3 * M, to: T0 + 5 * M },
      { from: T0 + 7 * M, to: T0 + 8 * M },
    ]);
  });

  it('ignores candles outside the range and reports nothing when complete', () => {
    const times = [T0 - M, T0, T0 + M, T0 + 2 * M];
    expect(findGaps(times, T0, T0 + 2 * M)).toEqual([]);
    expect(findGaps([], T0, T0 + 3 * M)).toEqual([{ from: T0, to: T0 + 3 * M }]);
  });
});

describe('mergeGaps / gapMinutes', () => {
  it('merges overlapping and touching gaps across symbols', () => {
    const merged = mergeGaps([
      { from: T0 + 5 * M, to: T0 + 7 * M },
      { from: T0, to: T0 + 2 * M },
      { from: T0 + 2 * M, to: T0 + 3 * M },
      { from: T0 + 6 * M, to: T0 + 9 * M },
    ]);
    expect(merged).toEqual([
      { from: T0, to: T0 + 3 * M },
      { from: T0 + 5 * M, to: T0 + 9 * M },
    ]);
    expect(gapMinutes(merged)).toBe(7);
  });
});

describe('flatCandles', () => {
  it('makes one final flat candle per missing minute at the given price', () => {
    const cs = flatCandles({ from: T0, to: T0 + 3 * M }, new Decimal('0.25'));
    expect(cs.map((c) => [c.openTime - T0, c.closeTime - T0, String(c.open), String(c.close), String(c.volume), c.trades, c.isFinal, c.source])).toEqual([
      [0, M - 1, '0.25', '0.25', '0', 0, true, 'align'],
      [M, 2 * M - 1, '0.25', '0.25', '0', 0, true, 'align'],
      [2 * M, 3 * M - 1, '0.25', '0.25', '0', 0, true, 'align'],
    ]);
  });
});

describe('incompleteBuckets / coverage', () => {
  it('counts every interval candle a gap touches', () => {
    // 08:59 .. 09:02 missing: touches the 08:00 and 09:00 hours, 2 x 15m, 3 x 3m
    const gaps = [{ from: T0 + 59 * M, to: T0 + H + 2 * M }];
    expect(incompleteBuckets(gaps, '1m')).toBe(3);
    expect(incompleteBuckets(gaps, '3m')).toBe(2); // 08:57-08:59, 09:00-09:02
    expect(incompleteBuckets(gaps, '15m')).toBe(2);
    expect(incompleteBuckets(gaps, '1h')).toBe(2);
    expect(incompleteBuckets(gaps, '1d')).toBe(1);
  });

  it('is zero for every interval when nothing is missing', () => {
    expect(Object.values(coverage([]))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('places week buckets on Monday 00:00 UTC', () => {
    // Sunday 2024-10-20 23:59 and Monday 2024-10-21 00:00 are in different weeks
    const sun = Date.UTC(2024, 9, 20, 23, 59);
    expect(incompleteBuckets([{ from: sun, to: sun + 2 * M }], '1w')).toBe(2);
  });
});

/** Just enough of Repo for alignRange, over an in-memory map of 1m candles. */
class MemRepo {
  readonly rows = new Map<number, Candle>();
  constructor(readonly symbol: string, times: number[] = [], price = '1') {
    for (const t of times) this.rows.set(t, { ...emptyCandle(t, new Decimal(price)), isFinal: true });
  }
  private sorted() {
    return [...this.rows.values()].sort((a, b) => a.openTime - b.openTime);
  }
  async openTimesInRange(a: number, b: number) {
    return this.sorted().map((c) => c.openTime).filter((t) => t >= a && t < b);
  }
  async candleBefore(t: number) {
    return this.sorted().filter((c) => c.openTime < t).at(-1) ?? null;
  }
  async firstCandle() {
    return this.sorted()[0] ?? null;
  }
  async upsertCandles(cs: Candle[]) {
    for (const c of cs) this.rows.set(c.openTime, c);
  }
}

describe('alignRange', () => {
  const log = createLogger('silent');
  const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => T0 + (a + i) * M);

  it('refills every symbol from its own source so all intervals line up', async () => {
    const chain = new MemRepo('OPZALUNA', [...range(0, 3), ...range(5, 10)]); // 3, 4 missing
    const quote = new MemRepo('LUNAUSDT', [...range(0, 6), ...range(8, 10)], '0.5'); // 6, 7 missing
    const derived = new MemRepo('OPZAUSDT', range(0, 2)); // 2 .. 9 missing
    const calls: string[] = [];
    const r = await alignRange(
      { chain, quote, derived } as unknown as { chain: Repo; quote: Repo; derived: Repo },
      {
        // Binance returns minute 6 only; minute 7 must be filled flat
        fetchQuote: async (a, b) => range(6, 7).filter((t) => t >= a && t <= b).map((t) => ({ ...emptyCandle(t, new Decimal('0.6')), isFinal: true })),
        rebuildChain: async (a, b) => {
          calls.push(`chain ${(a - T0) / M}-${(b - T0) / M}`);
          await chain.upsertCandles(flatCandles({ from: a, to: b }, new Decimal('1'), 'rebuild'));
        },
        rebuildDerived: async (a, b) => {
          calls.push(`derived ${(a - T0) / M}-${(b - T0) / M}`);
          await derived.upsertCandles(flatCandles({ from: a, to: b }, new Decimal('0.5'), 'rebuild'));
        },
      },
      T0,
      T0 + 10 * M,
      log,
    );
    expect(r.aligned).toBe(true);
    expect(r.symbols.map((s) => [s.symbol, s.missingBefore, s.missingAfter])).toEqual([
      ['OPZALUNA', 2, 0],
      ['LUNAUSDT', 2, 0],
      ['OPZAUSDT', 8, 0],
    ]);
    expect(calls).toEqual(['chain 3-5', 'derived 2-10']);
    expect(String(quote.rows.get(T0 + 6 * M)!.close)).toBe('0.6'); // from Binance
    const flat = quote.rows.get(T0 + 7 * M)!;
    expect([String(flat.close), flat.source]).toEqual(['0.6', 'align']); // previous close
  });

  it('changes nothing on a dry run and reports what is missing per interval', async () => {
    const chain = new MemRepo('OPZALUNA', range(0, 9));
    const quote = new MemRepo('LUNAUSDT', range(0, 10));
    const derived = new MemRepo('OPZAUSDT', range(0, 9));
    const fail = async () => {
      throw new Error('must not be called');
    };
    const r = await alignRange(
      { chain, quote, derived } as unknown as { chain: Repo; quote: Repo; derived: Repo },
      { fetchQuote: fail, rebuildChain: fail, rebuildDerived: fail },
      T0,
      T0 + 10 * M,
      log,
      { dryRun: true },
    );
    expect(r.aligned).toBe(false);
    expect(r.symbols.map((s) => [s.symbol, s.missingAfter, s.incomplete['5m'], s.incomplete['1h']])).toEqual([
      ['OPZALUNA', 1, 1, 1],
      ['LUNAUSDT', 0, 0, 0],
      ['OPZAUSDT', 1, 1, 1],
    ]);
    expect(chain.rows.size).toBe(9);
  });
});
