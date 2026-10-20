import { createHash } from 'node:crypto';
import type { Config } from '../config';
import { buildCandles, type AggTrade } from '../candles/aggregator';
import type { Repo } from '../db/repo';
import type { Decimal } from '../util/decimal';
import type { RpcClient } from '../terra/rpc';
import { parseSwaps } from '../terra/events';
import type { PairAssets, Swap } from '../terra/types';
import type { Logger } from '../util/logger';

export function assetsOf(cfg: Config): PairAssets {
  return {
    opzaAsset: cfg.opzaAsset,
    opzaDecimals: cfg.opzaDecimals,
    lunaDenom: cfg.lunaDenom,
    lunaDecimals: cfg.lunaDecimals,
  };
}

export function txHashFromBytes(txB64: string): string {
  return createHash('sha256').update(Buffer.from(txB64, 'base64')).digest('hex').toUpperCase();
}

export function toAgg(s: Swap): AggTrade {
  if (s.tradeId === undefined) throw new Error('swap has no trade id yet');
  return {
    tradeId: s.tradeId,
    timeMs: s.timeMs,
    price: s.price,
    baseQty: s.baseQty,
    quoteQty: s.quoteQty,
    isBuy: s.side === 'BUY',
  };
}

export function sortSwaps(swaps: Swap[]): Swap[] {
  return swaps.sort((a, b) => a.height - b.height || a.msgIndex - b.msgIndex);
}

/** Scan [fromHeight, toHeight] with tx_search for swaps on the pair. */
export async function scanSwaps(
  rpc: RpcClient,
  cfg: Config,
  fromHeight: number,
  toHeight: number,
  log: Logger,
  chunk = 10_000,
): Promise<Swap[]> {
  const assets = assetsOf(cfg);
  const out: Swap[] = [];
  for (let a = fromHeight; a <= toHeight; a += chunk) {
    const b = Math.min(toHeight, a + chunk - 1);
    let txs = 0;
    for await (const tx of rpc.txsForContract(cfg.pairContract, a, b)) {
      txs++;
      if (tx.tx_result?.code) continue; // failed tx
      const height = Number(tx.height);
      const timeMs = await rpc.blockTime(height);
      out.push(...parseSwaps(tx.tx_result.events, { txHash: tx.hash, height, timeMs }, cfg.pairContract, assets, cfg.attrEncoding));
    }
    log.info({ fromHeight: a, toHeight: b, txs, swapsSoFar: out.length }, 'scanned block range');
  }
  return sortSwaps(out);
}

/**
 * Recompute final candles for [fromOpen, toOpenExclusive) from raw_swaps and
 * upsert them. Returns the close of the last candle (or the previous close).
 */
export async function rebuildRange(repo: Repo, fromOpen: number, toOpenExclusive: number): Promise<Decimal | null> {
  const prev = await repo.candleBefore(fromOpen);
  if (toOpenExclusive <= fromOpen) return prev?.close ?? null;
  const trades = await repo.swapsInRange(fromOpen, toOpenExclusive);
  const candles = buildCandles(trades, fromOpen, toOpenExclusive, prev?.close ?? null, 'rebuild');
  await repo.upsertCandles(candles);
  return candles.length ? candles[candles.length - 1].close : (prev?.close ?? null);
}
