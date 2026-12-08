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
 * --rpc-urls / --lcd-urls (comma separated) override RPC_URLS / LCD_URLS, e.g.
 * to scan with an archive node. Public nodes keep only recent blocks: when the
 * range starts before the oldest block the RPC serves, the scan starts there
 * and a warning says so. When no candle precedes the range, the price before it
 * is read from the pool reserves (LCD) just before the first swap in the range,
 * so the quiet minutes up to that swap are filled too.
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
import { LcdClient } from '../terra/lcd';
import type { Decimal } from '../util/decimal';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function urls(name: string): string[] | undefined {
  const v = arg(name);
  if (v === undefined) return undefined;
  const list = v.split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
  if (!list.length) throw new Error(`--${name}: no URLs`);
  return list;
}

function parseTime(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (Number.isNaN(ms)) throw new Error(`--${name}: cannot parse "${v}"`);
  return ms;
}

async function main(): Promise<void> {
  const loaded = loadConfig();
  const cfg: Config = { ...loaded, rpcUrls: urls('rpc-urls') ?? loaded.rpcUrls, lcdUrls: urls('lcd-urls') ?? loaded.lcdUrls };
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
  const rpc = new RpcClient(await rangeSearchRpcs(cfg, log), cfg.requestTimeoutMs, log.child({ mod: 'rpc' }));
  let fromH = arg('from-height') ? Number(arg('from-height')) : undefined;
  let toH = arg('to-height') ? Number(arg('to-height')) : undefined;
  if (fromH === undefined) {
    log.info('locating block heights for the time range (binary search)...');
    fromH = await rpc.heightAtOrAfter(fromMs!);
    toH = (await rpc.heightAtOrAfter(toMs)) - 1;
    // heightAtOrAfter starts at the oldest block the node serves; blocks are
    // ~6s apart, so a start more than a minute late means older ones are missing
    const firstMs = await rpc.blockTime(fromH);
    if (firstMs - fromMs! > MINUTE_MS) {
      log.warn(
        { requested: new Date(fromMs!).toISOString(), available: new Date(firstMs).toISOString(), fromH, rpc: cfg.rpcUrls },
        'RPC does not serve blocks that old; backfilling from its oldest block instead (use --rpc-urls with an archive node for older history)',
      );
      fromMs = firstMs;
    }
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
    const seed = (await repo.candleBefore(rebuildFrom)) ? null : await priceBefore(cfg, swaps, toH!, log);
    const last = await rebuildRange(repo, rebuildFrom, rebuildTo, seed);
    log.info(
      { from: new Date(rebuildFrom).toISOString(), to: new Date(rebuildTo).toISOString(), lastClose: last?.toString() },
      'candles rebuilt',
    );
  }
  return fromMs!;
}

/**
 * The RPC endpoints that answer a range tx_search, in configured order. Others
 * are left out of the whole backfill, block-time lookups included: publicnode,
 * for one, refuses range queries and load-balances over backends that keep
 * different amounts of history, so its answers about old blocks change per call.
 */
async function rangeSearchRpcs(cfg: Config, log: Logger): Promise<string[]> {
  const ok: string[] = [];
  for (const url of cfg.rpcUrls) {
    const rpc = new RpcClient([url], cfg.requestTimeoutMs, log.child({ mod: 'rpc' }, { level: 'silent' }));
    try {
      const latest = (await rpc.status()).latestHeight;
      for await (const _ of rpc.txsForContract(cfg.market.pairContract, latest - 100, latest, 1)) break;
      ok.push(url);
    } catch (err) {
      log.warn({ rpc: url, err: (err as Error).message.slice(0, 200) }, 'RPC cannot search a block range; not used for the backfill');
    }
  }
  if (!ok.length) throw new Error(`none of ${cfg.rpcUrls.join(', ')} can search a block range (tx_search); pass --rpc-urls`);
  log.info({ rpc: ok }, 'backfill RPC endpoints');
  return ok;
}

/**
 * Pool price just before the first swap of the range (or at its end when it
 * has none): with no swap in between, that is the price of every quiet minute
 * from the range start up to that swap. Null when the LCD no longer has the state.
 */
async function priceBefore(cfg: Config, swaps: { height: number }[], toH: number, log: Logger): Promise<Decimal | null> {
  const height = swaps.length ? swaps[0].height - 1 : toH;
  const lcd = new LcdClient(cfg.lcdUrls, cfg.requestTimeoutMs, log.child({ mod: 'lcd' }));
  try {
    const price = await lcd.spotPrice(cfg.market.pairContract, cfg.market.assets, height);
    log.info({ height, price: price.toString() }, 'no earlier candle: range opens at the pool price');
    return price;
  } catch (err) {
    log.warn(
      { height, err: (err as Error).message },
      'no earlier candle and no pool state at that height: candles start at the first swap (use --lcd-urls with an archive node)',
    );
    return null;
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('backfill failed:', err);
  process.exit(1);
});
