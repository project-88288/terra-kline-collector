/**
 * Backfill swaps + candles for a date range.
 *
 *   node dist/scripts/backfill.js --from 2026-10-01T00:00:00Z --to 2026-10-02T00:00:00Z
 *   node dist/scripts/backfill.js --from 1727740800000 --to 1727827200000
 *   node dist/scripts/backfill.js --from-height 15000000 --to-height 15010000
 *
 * Safe to run while the live collector is running: swaps are de-duplicated on
 * (tx_hash, msg_index) and candles are recomputed from raw_swaps. Candles are
 * rebuilt from the start of the range up to the last closed minute so that
 * later empty candles pick up the corrected previous close.
 */
import { loadConfig } from '../config';
import { createLogger } from '../util/logger';
import { createPool } from '../db/pool';
import { runMigrations } from '../db/migrate';
import { Repo } from '../db/repo';
import { RpcClient } from '../terra/rpc';
import { rebuildRange, scanSwaps } from '../collector/history';
import { MINUTE_MS, floorMinute } from '../util/time';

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
  const rpc = new RpcClient(cfg.rpcUrls, cfg.requestTimeoutMs, log.child({ mod: 'rpc' }));

  let fromMs = parseTime(arg('from'), 'from');
  let toMs = parseTime(arg('to'), 'to') ?? Date.now();
  let fromH = arg('from-height') ? Number(arg('from-height')) : undefined;
  let toH = arg('to-height') ? Number(arg('to-height')) : undefined;

  if (fromH === undefined) {
    if (fromMs === undefined) throw new Error('usage: --from <iso|ms> [--to <iso|ms>]  or  --from-height N --to-height M');
    log.info('locating block heights for the time range (binary search)...');
    fromH = await rpc.heightAtOrAfter(fromMs);
    toH = (await rpc.heightAtOrAfter(toMs)) - 1;
  } else {
    toH ??= (await rpc.status()).latestHeight;
    fromMs = await rpc.blockTime(fromH);
    toMs = await rpc.blockTime(toH);
  }
  if (toH! < fromH) throw new Error(`empty height range ${fromH}..${toH}`);
  log.info({ fromH, toH, from: new Date(fromMs!).toISOString(), to: new Date(toMs).toISOString() }, 'backfill range');

  await runMigrations(cfg.mysql, log);
  const pool = createPool(cfg.mysql);
  const repo = new Repo(pool, cfg.symbol, cfg.interval);
  try {
    const swaps = await scanSwaps(rpc, cfg, fromH, toH!, log);
    let inserted = 0;
    for (const s of swaps) if ((await repo.insertSwap(s)) !== null) inserted++;
    log.info({ found: swaps.length, inserted, duplicates: swaps.length - inserted }, 'swaps stored');

    const rebuildFrom = floorMinute(fromMs!);
    // stop before the minute the live collector may still be building
    const rebuildTo = floorMinute(Date.now() - cfg.closeGraceMs) - MINUTE_MS;
    if (rebuildTo > rebuildFrom) {
      const last = await rebuildRange(repo, rebuildFrom, rebuildTo);
      log.info(
        { from: new Date(rebuildFrom).toISOString(), to: new Date(rebuildTo).toISOString(), lastClose: last?.toString() },
        'candles rebuilt',
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('backfill failed:', err);
  process.exit(1);
});
