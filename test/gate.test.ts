import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/util/decimal';
import { type Candle, emptyCandle } from '../src/candles/aggregator';
import { MinuteGate } from '../src/candles/gate';
import { LiveIntervalCandle } from '../src/candles/intervals';

const T0 = 1_729_411_200_000; // 2024-10-20T08:00:00Z
const M = 60_000;
const c = (open: number, price: string, isFinal: boolean): Candle => {
  const k = emptyCandle(open, new Decimal(price));
  k.isFinal = isFinal;
  return k;
};
const seen = (out: Candle[]) => out.map((k) => [(k.openTime - T0) / M, k.close.toString(), k.isFinal]);

describe('MinuteGate', () => {
  it('passes everything until the clock is set', () => {
    const out: Candle[] = [];
    const g = new MinuteGate((k) => out.push(k));
    g.push(c(T0, '1', true));
    g.push(c(T0 + M, '2', false));
    expect(seen(out)).toEqual([[0, '1', true], [1, '2', false]]);
  });

  it('holds a source that is ahead until the shared minute moves on', () => {
    const out: Candle[] = [];
    const g = new MinuteGate((k) => out.push(k));
    g.advance(T0);
    g.push(c(T0, '1', false));
    g.push(c(T0, '1.5', true)); // source closed minute 0 before the others: still open here
    g.push(c(T0 + M, '2', false)); // and opened minute 1: held
    g.push(c(T0 + M, '2.5', false)); // latest kept
    expect(seen(out)).toEqual([[0, '1', false], [0, '1.5', false]]);

    g.advance(T0 + M); // every symbol closed minute 0
    expect(seen(out).slice(2)).toEqual([[0, '1.5', true], [1, '2.5', false]]);

    g.push(c(T0 + M, '3', false));
    expect(seen(out).slice(4)).toEqual([[1, '3', false]]);
  });

  it('releases several held minutes in order', () => {
    const out: Candle[] = [];
    const g = new MinuteGate((k) => out.push(k));
    g.advance(T0);
    g.push(c(T0, '1', true));
    g.push(c(T0 + M, '2', true));
    g.push(c(T0 + 2 * M, '3', false));
    out.length = 0;
    g.advance(T0 + 2 * M);
    expect(seen(out)).toEqual([[0, '1', true], [1, '2', true], [2, '3', false]]);
  });

  it('passes a lagging source as is and ignores a clock going back', () => {
    const out: Candle[] = [];
    const g = new MinuteGate((k) => out.push(k));
    g.advance(T0 + 5 * M);
    g.advance(T0 + 4 * M);
    g.push(c(T0 + 4 * M, '1', true)); // late minute, e.g. Binance catching up
    g.push(c(T0 + 5 * M, '2', true));
    expect(seen(out)).toEqual([[4, '1', true], [5, '2', false]]);
  });

  it('rolls a higher interval over together with the shared minute', async () => {
    const out: Candle[] = [];
    const r = new LiveIntervalCandle('3m', async () => null);
    let q = Promise.resolve();
    const g = new MinuteGate((k) => {
      q = q.then(async () => void out.push(await r.onMinute(k)));
    });
    g.advance(T0 + 2 * M);
    g.push(c(T0 + 2 * M, '1', true)); // last minute of the 08:00 3m candle, closed early by its source
    g.push(c(T0 + 3 * M, '2', false)); // first minute of 08:03: held
    await q;
    expect(out.map((k) => [(k.openTime - T0) / M, k.isFinal])).toEqual([[0, false]]);
    g.advance(T0 + 3 * M);
    await q;
    expect(out.map((k) => [(k.openTime - T0) / M, k.isFinal])).toEqual([[0, false], [0, true], [3, false]]);
  });
});
