import { createHash } from 'node:crypto';
import type { Config, Market } from '../config';
import { buildCandles, type AggTrade } from '../candles/aggregator';
import type { Repo } from '../db/repo';
import type { Decimal } from '../util/decimal';
import type { RpcClient } from '../terra/rpc';
import { parseSwaps } from '../terra/events';
import type { Swap } from '../terra/types';
import type { Logger } from '../util/logger';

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

/** Scan [fromHeight, toHeight] with tx_search for swaps on the market's pair. */
export async function scanSwaps(
  rpc: RpcClient,
  cfg: Config,
  market: Market,
  fromHeight: number,
  toHeight: number,
  log: Logger,
  chunk = 10_000,
): Promise<Swap[]> {
  const out: Swap[] = [];
  for (let a = fromHeight; a <= toHeight; a += chunk) {
    const b = Math.min(toHeight, a + chunk - 1);
    let txs = 0;
    for await (const tx of rpc.txsForContract(market.pairContract, a, b)) {
      txs++;
      if (tx.tx_result?.code) continue; // failed tx
      const height = Number(tx.height);
      const timeMs = await rpc.blockTime(height);
      out.push(...parseSwaps(tx.tx_result.events, { txHash: tx.hash, height, timeMs }, market.pairContract, market.assets, cfg.attrEncoding));
    }
    log.info({ symbol: market.symbol, fromHeight: a, toHeight: b, txs, swapsSoFar: out.length }, 'scanned block range');
  }
  return sortSwaps(out);
}

/**
 * Recompute final candles for [fromOpen, toOpenExclusive) from raw_swaps and
 * upsert them. Returns the close of the last candle (or the previous close).
 * `seedClose` is the price before the range, used only when no earlier candle
 * is stored; without either, minutes before the first swap are skipped.
 */
export async function rebuildRange(
  repo: Repo,
  fromOpen: number,
  toOpenExclusive: number,
  seedClose: Decimal | null = null,
): Promise<Decimal | null> {
  const prevClose = (await repo.candleBefore(fromOpen))?.close ?? seedClose;
  if (toOpenExclusive <= fromOpen) return prevClose;
  const trades = await repo.swapsInRange(fromOpen, toOpenExclusive);
  const candles = buildCandles(trades, fromOpen, toOpenExclusive, prevClose, 'rebuild');
  await repo.upsertCandles(candles);
  return candles.length ? candles[candles.length - 1].close : prevClose;
}
