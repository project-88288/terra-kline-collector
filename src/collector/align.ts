import type { Candle } from '../candles/aggregator';
import { type Gap, coverage, findGaps, flatCandles, gapMinutes, mergeGaps } from '../candles/align';
import type { Interval } from '../candles/intervals';
import type { Repo } from '../db/repo';
import type { Logger } from '../util/logger';
import { MINUTE_MS } from '../util/time';

/** The three symbols that must line up minute for minute: OPZALUNA, LUNAUSDT and OPZAUSDT = OPZALUNA x LUNAUSDT. */
export interface AlignRepos {
  chain: Repo;
  quote: Repo;
  derived: Repo;
}

/** How each symbol's missing minutes are refilled from its own source. */
export interface AlignOps {
  /** Quote market (Binance) 1m candles with open time in [fromOpen, toOpen]. */
  fetchQuote(fromOpen: number, toOpen: number): Promise<Candle[]>;
  /** Rebuild chain candles [fromOpen, toOpenExclusive) from raw_swaps. */
  rebuildChain(fromOpen: number, toOpenExclusive: number): Promise<void>;
  /** Recompute derived candles [fromOpen, toOpenExclusive) from the two markets. */
  rebuildDerived(fromOpen: number, toOpenExclusive: number): Promise<void>;
  /** Stored quote candles changed from `fromOpen` on (to refresh live rollups). */
  quoteChanged?(fromOpen: number): void;
}

export interface SymbolAlignment {
  symbol: string;
  /** Missing minutes found, and left after repair (same as found on a dry run). */
  missingBefore: number;
  missingAfter: number;
  gaps: Gap[];
  /** Per interval, the candles still missing at least one minute. */
  incomplete: Record<Interval, number>;
}

export interface AlignResult {
  from: number;
  to: number;
  symbols: SymbolAlignment[];
  /** True when every symbol has a 1m candle for every minute, so every interval lines up. */
  aligned: boolean;
}

/** First minute both markets have a candle for (OPZAUSDT cannot start earlier), or null if either is empty. */
export async function commonStart(repos: AlignRepos): Promise<number | null> {
  const [a, b] = [await repos.chain.firstCandle(), await repos.quote.firstCandle()];
  return a && b ? Math.max(a.openTime, b.openTime) : null;
}

async function gapsOf(repo: Repo, from: number, to: number): Promise<Gap[]> {
  return findGaps(await repo.openTimesInRange(from, to), from, to);
}

/**
 * Make OPZALUNA, LUNAUSDT and OPZAUSDT hold a 1m candle for every closed
 * minute of [from, to), so that every rolled-up interval (3m .. 1w) has the
 * same buckets, each built from the same minutes, in all three symbols.
 *
 *  - LUNAUSDT: missing minutes are fetched from Binance again; minutes Binance
 *    does not have (maintenance) become flat candles at the previous close;
 *  - OPZALUNA: missing minutes are rebuilt from raw_swaps (previous close when
 *    no swap), like the startup rebuild;
 *  - OPZAUSDT: recomputed over its own gaps and every repaired range above.
 *
 * Minutes before a symbol's first known price cannot be filled: run the
 * backfill script for that range. `dryRun` only reports.
 */
export async function alignRange(
  repos: AlignRepos,
  ops: AlignOps,
  from: number,
  to: number,
  log: Logger,
  opts: { dryRun?: boolean } = {},
): Promise<AlignResult> {
  const { chain, quote, derived } = repos;
  const before = {
    chain: await gapsOf(chain, from, to),
    quote: await gapsOf(quote, from, to),
    derived: await gapsOf(derived, from, to),
  };

  if (!opts.dryRun) {
    if (before.quote.length) {
      for (const g of before.quote) {
        const fetched = await ops.fetchQuote(g.from, g.to - MINUTE_MS);
        await quote.upsertCandles(fetched.filter((c) => c.openTime >= g.from && c.openTime < g.to));
      }
      for (const g of await gapsOf(quote, from, to)) {
        const prev = (await quote.candleBefore(g.from))?.close;
        if (prev === undefined) continue; // before the first LUNA price
        await quote.upsertCandles(flatCandles(g, prev));
        log.info({ symbol: quote.symbol, from: g.from, to: g.to, price: prev.toString() }, 'filled minutes Binance did not report');
      }
      ops.quoteChanged?.(before.quote[0].from);
    }
    for (const g of before.chain) await ops.rebuildChain(g.from, g.to);
    for (const g of mergeGaps([...before.chain, ...before.quote, ...before.derived])) {
      await ops.rebuildDerived(g.from, g.to);
    }
  }

  const symbols: SymbolAlignment[] = [];
  for (const [key, repo] of Object.entries({ chain, quote, derived }) as Array<[keyof typeof before, Repo]>) {
    const gaps = opts.dryRun ? before[key] : await gapsOf(repo, from, to);
    const s: SymbolAlignment = {
      symbol: repo.symbol,
      missingBefore: gapMinutes(before[key]),
      missingAfter: gapMinutes(gaps),
      gaps,
      incomplete: coverage(gaps),
    };
    symbols.push(s);
    if (s.missingBefore || s.missingAfter) {
      log.info(
        { symbol: s.symbol, missingBefore: s.missingBefore, missingAfter: s.missingAfter, firstGap: gaps[0], dryRun: !!opts.dryRun },
        s.missingAfter ? 'candles missing' : 'candles aligned',
      );
    }
  }
  return { from, to, symbols, aligned: symbols.every((s) => s.missingAfter === 0) };
}
