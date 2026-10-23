import { Decimal, fromBaseUnits } from '../util/decimal';
import type { AttrEncoding } from '../config';
import type { AbciEvent, PairAssets, Swap } from './types';

const PLAIN_KEYS = new Set(['_contract_address', 'action', 'offer_asset', 'ask_asset', 'offer_amount', 'return_amount']);

function b64(s: string): string {
  return Buffer.from(s, 'base64').toString('utf8');
}

/**
 * Normalise attribute encoding. Tendermint 0.34 base64-encodes keys/values,
 * CometBFT >= 0.37 (current Terra) sends plain strings.
 */
export function decodeEvents(events: AbciEvent[], enc: AttrEncoding): AbciEvent[] {
  let useB64 = enc === 'base64';
  if (enc === 'auto') {
    const wasmKeys = events.filter((e) => e.type === 'wasm').flatMap((e) => e.attributes.map((a) => a.key));
    useB64 = wasmKeys.length > 0 && !wasmKeys.some((k) => PLAIN_KEYS.has(k));
  }
  if (!useB64) return events;
  return events.map((e) => ({
    type: e.type,
    attributes: e.attributes.map((a) => ({ key: b64(a.key ?? ''), value: b64(a.value ?? '') })),
  }));
}

/**
 * Split a wasm event into one attribute map per contract execution.
 * wasmd emits one `wasm` event per execution, but some indexers merge them,
 * so every `_contract_address` starts a new group.
 */
function splitWasmEvent(ev: AbciEvent): Array<Map<string, string>> {
  const groups: Array<Map<string, string>> = [];
  let cur: Map<string, string> | null = null;
  for (const { key, value } of ev.attributes) {
    if (key === '_contract_address' || cur === null) {
      cur = new Map();
      groups.push(cur);
    }
    if (!cur.has(key)) cur.set(key, value);
  }
  return groups;
}

export interface SwapContext {
  txHash: string;
  height: number;
  timeMs: number;
}

/** Turn offer/return amounts into a normalised swap, or null if it is not a base<->quote swap. */
export function swapFromAmounts(
  assets: PairAssets,
  offerAsset: string,
  askAsset: string,
  offerAmount: string,
  returnAmount: string,
): Pick<Swap, 'side' | 'price' | 'baseQty' | 'quoteQty'> | null {
  let side: Swap['side'];
  let baseQty: Decimal;
  let quoteQty: Decimal;
  if (offerAsset === assets.quoteAsset && askAsset === assets.baseAsset) {
    side = 'BUY'; // taker gives quote, receives base
    quoteQty = fromBaseUnits(offerAmount, assets.quoteDecimals);
    baseQty = fromBaseUnits(returnAmount, assets.baseDecimals);
  } else if (offerAsset === assets.baseAsset && askAsset === assets.quoteAsset) {
    side = 'SELL';
    baseQty = fromBaseUnits(offerAmount, assets.baseDecimals);
    quoteQty = fromBaseUnits(returnAmount, assets.quoteDecimals);
  } else {
    return null;
  }
  if (baseQty.lte(0) || quoteQty.lte(0)) return null;
  return { side, baseQty, quoteQty, price: quoteQty.div(baseQty) };
}

/** Extract every swap on `pairContract` from a tx's ABCI events. */
export function parseSwaps(
  rawEvents: AbciEvent[],
  ctx: SwapContext,
  pairContract: string,
  assets: PairAssets,
  enc: AttrEncoding = 'auto',
): Swap[] {
  const events = decodeEvents(rawEvents ?? [], enc);
  const out: Swap[] = [];
  let ordinal = 0;
  for (const ev of events) {
    if (ev.type !== 'wasm') continue;
    for (const g of splitWasmEvent(ev)) {
      const idx = ordinal++;
      if (g.get('_contract_address') !== pairContract || g.get('action') !== 'swap') continue;
      const offerAsset = g.get('offer_asset');
      const askAsset = g.get('ask_asset');
      const offerAmount = g.get('offer_amount');
      const returnAmount = g.get('return_amount');
      if (!offerAsset || !askAsset || !offerAmount || !returnAmount) continue;
      const s = swapFromAmounts(assets, offerAsset, askAsset, offerAmount, returnAmount);
      if (!s) continue;
      out.push({
        txHash: ctx.txHash.toUpperCase(),
        msgIndex: idx,
        height: ctx.height,
        timeMs: ctx.timeMs,
        offerAsset,
        askAsset,
        offerAmount,
        returnAmount,
        ...s,
      });
    }
  }
  return out;
}

/**
 * Pool reserves -> spot price (quote per base). Works for Astroport / Terraswap / White Whale `{"pool":{}}`.
 * Exact for constant-product pools; for concentrated pools it only approximates the price.
 */
export function spotFromPool(pool: unknown, assets: PairAssets): Decimal | null {
  const list = (pool as { assets?: unknown[] })?.assets;
  if (!Array.isArray(list)) return null;
  let base: Decimal | null = null;
  let quote: Decimal | null = null;
  for (const a of list as Array<{ info?: any; amount?: string }>) {
    const id: string | undefined =
      a.info?.native_token?.denom ?? a.info?.token?.contract_addr ?? a.info?.native ?? a.info?.cw20;
    if (!id || typeof a.amount !== 'string') continue;
    if (id === assets.baseAsset) base = fromBaseUnits(a.amount, assets.baseDecimals);
    else if (id === assets.quoteAsset) quote = fromBaseUnits(a.amount, assets.quoteDecimals);
  }
  if (!base || !quote || base.lte(0)) return null;
  return quote.div(base);
}

export function toDecimal(v: string): Decimal {
  return new Decimal(v);
}
