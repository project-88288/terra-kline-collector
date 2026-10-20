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

/** A swap on the OPZA/LUNA pair, normalised to "price = LUNA per OPZA". */
export interface Swap {
  txHash: string;
  /** Index of the wasm event inside the tx - with txHash, the dedupe key. */
  msgIndex: number;
  height: number;
  /** Block time in epoch ms (UTC). */
  timeMs: number;
  /** BUY = taker paid LUNA and received OPZA (Binance "taker buy"). */
  side: Side;
  price: Decimal;
  /** OPZA amount. */
  baseQty: Decimal;
  /** LUNA amount. */
  quoteQty: Decimal;
  offerAsset: string;
  askAsset: string;
  offerAmount: string;
  returnAmount: string;
  /** Internal auto-increment id (raw_swaps.id), set after persistence. */
  tradeId?: number;
}

export interface PairAssets {
  opzaAsset: string;
  opzaDecimals: number;
  lunaDenom: string;
  lunaDecimals: number;
}
