import type { Decimal } from '../util/decimal';
import { MINUTE_MS } from '../util/time';
import { type Candle, type CandleSource, emptyCandle } from './aggregator';
import { INTERVALS, INTERVAL_MS, type Interval, floorInterval } from './intervals';

/** Missing minutes [from, to), both minute aligned. */
export interface Gap {
  from: number;
  to: number;
}

/** Minutes of [fromOpen, toOpenExclusive) with no candle, as ranges. `openTimes` must be ascending. */
export function findGaps(openTimes: number[], fromOpen: number, toOpenExclusive: number): Gap[] {
  const gaps: Gap[] = [];
  let expect = fromOpen;
  for (const t of openTimes) {
    if (t < expect) continue;
    if (t >= toOpenExclusive) break;
    if (t > expect) gaps.push({ from: expect, to: t });
    expect = t + MINUTE_MS;
  }
  if (expect < toOpenExclusive) gaps.push({ from: expect, to: toOpenExclusive });
  return gaps;
}

/** Sort and merge overlapping or touching gaps. */
export function mergeGaps(gaps: Gap[]): Gap[] {
  const sorted = [...gaps].sort((a, b) => a.from - b.from);
  const out: Gap[] = [];
  for (const g of sorted) {
    const last = out[out.length - 1];
    if (last && g.from <= last.to) last.to = Math.max(last.to, g.to);
    else out.push({ ...g });
  }
  return out;
}

export function gapMinutes(gaps: Gap[]): number {
  return gaps.reduce((n, g) => n + (g.to - g.from) / MINUTE_MS, 0);
}

/** Final flat candles (o=h=l=c=price, no volume) for every minute of a gap. */
export function flatCandles(gap: Gap, price: Decimal, source: CandleSource = 'align'): Candle[] {
  const out: Candle[] = [];
  for (let t = gap.from; t < gap.to; t += MINUTE_MS) {
    const c = emptyCandle(t, price, source);
    c.isFinal = true;
    out.push(c);
  }
  return out;
}

/** Number of `interval` candles that miss at least one minute because of `gaps`. */
export function incompleteBuckets(gaps: Gap[], interval: Interval): number {
  const size = INTERVAL_MS[interval];
  const buckets = new Set<number>();
  for (const g of gaps) {
    for (let b = floorInterval(g.from, interval); b < g.to; b += size) buckets.add(b);
  }
  return buckets.size;
}

/** incompleteBuckets for every supported interval. */
export function coverage(gaps: Gap[]): Record<Interval, number> {
  return Object.fromEntries(INTERVALS.map((i) => [i, incompleteBuckets(gaps, i)])) as Record<Interval, number>;
}
