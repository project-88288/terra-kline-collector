/**
 * Backfill candles for a date range.
 *
 *   node dist/scripts/backfill.js --from 2026-10-01T00:00:00Z --to 2026-10-02T00:00:00Z
 *   node dist/scripts/backfill.js --from 1727740800000 --to 1727827200000
 *   node dist/scripts/backfill.js --from-height 15000000 --to-height 15010000
 *   node dist/scripts/backfill.js --symbol LUNAUSDT --from 2026-10-01T00:00:00Z
 *
 * --symbol (default OPZALUNA):
 *   OPZALUNA  scan the chain for swaps and rebuild candles from raw_swaps
 *   LUNAUSDT  copy 1m klines from Binance (time range only)
 *   OPZAUSDT  only recompute from the two above
 * OPZAUSDT is recomputed over the range in every case.
 *
 * Safe to run while the live collector is running: swaps are de-duplicated on
 * (tx_hash, msg_index) and candles are upserted. Candles are rebuilt from the
 * start of the range up to the last closed minute so that later empty candles
 * pick up the corrected previous close. Restart the collector afterwards if
 * the backfill changed minutes it had already seen live.
 */
import { type Config, loadConfig } from '../config';
import { type Logger, createLogger } from '../util/logger';
import { createPool } from '../db/pool';
import { runMigrations } from '../db/migrate';
import { Repo } from '../db/repo';
import { RpcClient } from '../terra/rpc';
import { rebuildRange, scanSwaps } from '../collector/history';
import { rebuildDerivedRange } from '../collector/derived';
import { MINUTE_MS, floorMinute } from '../util/time';
import { BinanceKlines, candleFromBinance } from '../binance/source';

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

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  const { market, binance, derived } = cfg;
  const symbol = (arg('symbol') ?? market.symbol).toUpperCase();
  const symbols = [market.symbol, binance.symbol, derived.symbol];
  if (!symbols.includes(symbol)) throw new Error(`--symbol: unknown "${symbol}" (have ${symbols.join(', ')})`);

  let fromMs = parseTime(arg('from'), 'from');
  const toMs = parseTime(arg('to'), 'to') ?? Date.now();
  if (fromMs === undefined && (symbol !== market.symbol || arg('from-height') === undefined)) {
    throw new Error('usage: --from <iso|ms> [--to <iso|ms>]  or (OPZALUNA only)  --from-height N [--to-height M]');
  }

  await runMigrations(cfg.mysql, log);
  const pool = createPool(cfg.mysql);
  const repoOf = (s: string) => new Repo(pool, s, cfg.interval);
  // exclusive end: stop at the minute the live collector may still be building
  const rebuildTo = floorMinute(Date.now() - cfg.closeGraceMs);
  try {
    if (symbol === market.symbol) fromMs = await backfillChain(cfg, repoOf(symbol), fromMs, toMs, rebuildTo, log);
    if (symbol === binance.symbol) {
      const api = new BinanceKlines(binance.restUrls, cfg.requestTimeoutMs, log.child({ mod: 'binance' }));
      const rows = await api.range(symbol, floorMinute(fromMs!), Math.min(floorMinute(toMs), rebuildTo - MINUTE_MS));
      await repoOf(symbol).upsertCandles(rows.map((r) => candleFromBinance(r, Date.now(), 'rebuild')));
      log.info({ symbol, candles: rows.length, from: new Date(fromMs!).toISOString() }, 'binance klines stored');
    }
    const from = floorMinute(fromMs!);
    if (rebuildTo > from) {
      const candles = await rebuildDerivedRange(repoOf(derived.symbol), repoOf(market.symbol), repoOf(binance.symbol), from, rebuildTo);
      log.info({ symbol: derived.symbol, candles: candles.length, lastClose: candles.at(-1)?.close.toString() }, 'derived candles rebuilt');
    }
  } finally {
    await pool.end();
  }
}

/** Scan the chain for OPZA/LUNA swaps and rebuild its candles; returns the range start (ms). */
async function backfillChain(
  cfg: Config,
  repo: Repo,
  fromMs: number | undefined,
  toMs: number,
  rebuildTo: number,
  log: Logger,
): Promise<number> {
  const rpc = new RpcClient(cfg.rpcUrls, cfg.requestTimeoutMs, log.child({ mod: 'rpc' }));
  let fromH = arg('from-height') ? Number(arg('from-height')) : undefined;
  let toH = arg('to-height') ? Number(arg('to-height')) : undefined;
  if (fromH === undefined) {
    log.info('locating block heights for the time range (binary search)...');
    fromH = await rpc.heightAtOrAfter(fromMs!);
    toH = (await rpc.heightAtOrAfter(toMs)) - 1;
  } else {
    toH ??= (await rpc.status()).latestHeight;
    fromMs = await rpc.blockTime(fromH);
  }
  if (toH! < fromH) throw new Error(`empty height range ${fromH}..${toH}`);
  log.info({ fromH, toH, from: new Date(fromMs!).toISOString(), pair: cfg.market.pairContract }, 'backfill range');

  const swaps = await scanSwaps(rpc, cfg, cfg.market, fromH, toH!, log);
  let inserted = 0;
  for (const s of swaps) if ((await repo.insertSwap(s)) !== null) inserted++;
  log.info({ found: swaps.length, inserted, duplicates: swaps.length - inserted }, 'swaps stored');

  const rebuildFrom = floorMinute(fromMs!);
  if (rebuildTo > rebuildFrom) {
    const last = await rebuildRange(repo, rebuildFrom, rebuildTo);
    log.info(
      { from: new Date(rebuildFrom).toISOString(), to: new Date(rebuildTo).toISOString(), lastClose: last?.toString() },
      'candles rebuilt',
    );
  }
  return fromMs!;
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('backfill failed:', err);
  process.exit(1);
});
