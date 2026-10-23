import type { Decimal } from '../util/decimal';

export interface AbciAttribute {
  key: string;
  value: string;
  index?: boolean;
}
export interface AbciEvent {
  type: string;
  attributes: AbciAttribute[];
}

export type Side = 'BUY' | 'SELL';

/** A swap on a pair, normalised to "price = quote per base" (OPZA/LUNA: LUNA per OPZA). */
export interface Swap {
  txHash: string;
  /** Index of the wasm event inside the tx - with txHash, the dedupe key. */
  msgIndex: number;
  height: number;
  /** Block time in epoch ms (UTC). */
  timeMs: number;
  /** BUY = taker paid quote and received base (Binance "taker buy"). */
  side: Side;
  price: Decimal;
  /** Base amount. */
  baseQty: Decimal;
  /** Quote amount. */
  quoteQty: Decimal;
  offerAsset: string;
  askAsset: string;
  offerAmount: string;
  returnAmount: string;
  /** Internal auto-increment id (raw_swaps.id), set after persistence. */
  tradeId?: number;
}

/** Asset ids (CW20 address or native denom) as they appear in swap events / pool info. */
export interface PairAssets {
  baseAsset: string;
  baseDecimals: number;
  quoteAsset: string;
  quoteDecimals: number;
}
