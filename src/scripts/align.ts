/**
 * Check, and repair, that OPZALUNA, LUNAUSDT and OPZAUSDT line up: a 1m
 * candle for every closed minute in all three, so every interval (1m .. 1w)
 * has the same candles, built from the same minutes, in each symbol.
 *
 *   node dist/scripts/align.js                      # whole common history
 *   node dist/scripts/align.js --from 2026-10-01T00:00:00Z --to 2026-11-01T00:00:00Z
 *   node dist/scripts/align.js --check              # report only, change nothing
 *
 * --from defaults to the first minute both OPZALUNA and LUNAUSDT have, --to to
 * the last closed minute. Missing LUNAUSDT minutes are fetched from Binance
 * again (flat at the previous close where Binance has none), missing OPZALUNA
 * minutes are rebuilt from raw_swaps, and OPZAUSDT is recomputed over both.
 * Safe to run while the collector is live. Exits 1 when minutes are still
 * missing afterwards (2 on a --check that finds any).
 */
import { loadConfig } from '../config';
import { createLogger } from '../util/logger';
import { createPool } from '../db/pool';
import { runMigrations } from '../db/migrate';
import { Repo } from '../db/repo';
import { rebuildRange } from '../collector/history';
import { rebuildDerivedRange } from '../collector/derived';
import { type AlignResult, alignRange, commonStart } from '../collector/align';
import { BinanceKlines, candleFromBinance } from '../binance/source';
import { INTERVALS } from '../candles/intervals';
import { floorMinute } from '../util/time';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseTime(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (Number.isNaN(ms)) throw new Error(`--${name}: cannot parse "${v}"`);
  return ms;
}

const iso = (ms: number) => new Date(ms).toISOString();

function printReport(r: AlignResult, firsts: Record<string, number | null>): void {
  const w = 10;
  const pad = (v: unknown) => String(v).padStart(w);
  const lines = [
    `range ${iso(r.from)} .. ${iso(r.to)} (exclusive)`,
    '',
    `${'symbol'.padEnd(w)}  first candle`,
    ...r.symbols.map((s) => `${s.symbol.padEnd(w)}  ${firsts[s.symbol] === null ? '-' : iso(firsts[s.symbol]!)}`),
    '',
    'missing 1m minutes, then candles per interval still missing a minute:',
    `${'symbol'.padEnd(w)}${pad('before')}${pad('after')}${INTERVALS.map(pad).join('')}`,
    ...r.symbols.map(
      (s) => `${s.symbol.padEnd(w)}${pad(s.missingBefore)}${pad(s.missingAfter)}${INTERVALS.map((i) => pad(s.incomplete[i])).join('')}`,
    ),
    '',
    r.aligned ? 'aligned: every symbol has every minute, all intervals line up' : 'NOT aligned: see gaps below',
  ];
  for (const s of r.symbols) {
    for (const g of s.gaps.slice(0, 10)) lines.push(`  ${s.symbol} missing ${iso(g.from)} .. ${iso(g.to)}`);
    if (s.gaps.length > 10) lines.push(`  ${s.symbol} ... ${s.gaps.length - 10} more gaps`);
  }
  // eslint-disable-next-line no-console
  console.log(lines.join('\n'));
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  const dryRun = process.argv.includes('--check');
  await runMigrations(cfg.mysql, log);
  const pool = createPool(cfg.mysql);
  const repos = {
    chain: new Repo(pool, cfg.market.symbol, cfg.interval),
    quote: new Repo(pool, cfg.binance.symbol, cfg.interval),
    derived: new Repo(pool, cfg.derived.symbol, cfg.interval),
  };
  const api = new BinanceKlines(cfg.binance.restUrls, cfg.requestTimeoutMs, log.child({ mod: 'binance' }));
  try {
    const start = await commonStart(repos);
    const fromArg = parseTime(arg('from'), 'from');
    if (start === null && fromArg === undefined) {
      throw new Error(`no ${cfg.market.symbol} or ${cfg.binance.symbol} candles yet: run the backfill script first`);
    }
    const lastClosed = floorMinute(Date.now() - cfg.closeGraceMs); // exclusive, never the live minute
    const from = floorMinute(fromArg ?? start!);
    const to = Math.min(floorMinute(parseTime(arg('to'), 'to') ?? lastClosed), lastClosed);
    if (to <= from) throw new Error(`empty range ${iso(from)} .. ${iso(to)}`);

    const result = await alignRange(
      repos,
      {
        fetchQuote: async (a, b) => (await api.range(cfg.binance.symbol, a, b)).map((r) => candleFromBinance(r, Date.now(), 'rebuild')),
        rebuildChain: async (a, b) => void (await rebuildRange(repos.chain, a, b)),
        rebuildDerived: async (a, b) => void (await rebuildDerivedRange(repos.derived, repos.chain, repos.quote, a, b)),
      },
      from,
      to,
      log,
      { dryRun },
    );
    const firsts: Record<string, number | null> = {};
    for (const repo of Object.values(repos)) firsts[repo.symbol] = (await repo.firstCandle())?.openTime ?? null;
    printReport(result, firsts);
    if (!result.aligned) process.exitCode = dryRun ? 2 : 1;
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('align failed:', err);
  process.exit(1);
});
