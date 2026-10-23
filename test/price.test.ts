import { describe, expect, it } from 'vitest';
import { Decimal, fmt, fromBaseUnits, toDb } from '../src/util/decimal';
import { parseSwaps, spotFromPool, swapFromAmounts } from '../src/terra/events';
import type { AbciEvent, PairAssets } from '../src/terra/types';

const OPZA = 'terra1opzatokencontractxxxxxxxxxxxxxxxxxxxxxx';
const PAIR = 'terra1paircontractxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const assets6: PairAssets = { baseAsset: OPZA, baseDecimals: 6, quoteAsset: 'uluna', quoteDecimals: 6 };
const assets18: PairAssets = { ...assets6, baseDecimals: 18 };

describe('decimal math', () => {
  it('scales base units exactly', () => {
    expect(fromBaseUnits('1234567', 6).toString()).toBe('1.234567');
    expect(fromBaseUnits('1', 18).toFixed(18)).toBe('0.000000000000000001');
    // beyond Number.MAX_SAFE_INTEGER and float precision
    expect(fromBaseUnits('340282366920938463463374607431768211455', 18).toFixed(18)).toBe(
      '340282366920938463463.374607431768211455',
    );
  });

  it('rejects non-integer / float inputs', () => {
    expect(() => fromBaseUnits('1.5', 6)).toThrow();
    expect(() => fromBaseUnits('-1', 6)).toThrow();
    expect(() => fromBaseUnits('1e6', 6)).toThrow();
  });

  it('avoids float error (0.1 + 0.2)', () => {
    expect(new Decimal('0.1').plus('0.2').toString()).toBe('0.3');
  });

  it('formats like Binance and DB', () => {
    expect(fmt(new Decimal('0.0001'), 8)).toBe('0.00010000');
    expect(fmt(new Decimal('0.000000015'), 8)).toBe('0.00000002'); // half-up
    expect(toDb(new Decimal('1.5'))).toBe('1.500000000000000000');
    expect(fmt(new Decimal('1e-12'), 8)).toBe('0.00000000');
  });
});

describe('swap price', () => {
  it('BUY: LUNA offered, OPZA returned (taker buy)', () => {
    // pay 2 LUNA, receive 40,000 OPZA -> 0.00005 LUNA/OPZA
    const s = swapFromAmounts(assets6, 'uluna', OPZA, '2000000', '40000000000')!;
    expect(s.side).toBe('BUY');
    expect(s.baseQty.toString()).toBe('40000');
    expect(s.quoteQty.toString()).toBe('2');
    expect(s.price.toString()).toBe('0.00005');
  });

  it('SELL: OPZA offered, LUNA returned', () => {
    const s = swapFromAmounts(assets6, OPZA, 'uluna', '1000000', '3000000')!;
    expect(s.side).toBe('SELL');
    expect(s.price.toString()).toBe('3');
  });

  it('handles 18-decimal OPZA', () => {
    // 1 LUNA buys 1e9 OPZA (18 dp) -> 1e-9 LUNA/OPZA
    const s = swapFromAmounts(assets18, 'uluna', OPZA, '1000000', '1000000000000000000000000000')!;
    expect(s.price.toFixed(18)).toBe('0.000000001000000000');
  });

  it('ignores unrelated assets and zero amounts', () => {
    expect(swapFromAmounts(assets6, 'uusd', OPZA, '1', '1')).toBeNull();
    expect(swapFromAmounts(assets6, 'uluna', OPZA, '0', '10')).toBeNull();
  });
});

function wasm(attrs: Record<string, string>): AbciEvent {
  return { type: 'wasm', attributes: Object.entries(attrs).map(([key, value]) => ({ key, value })) };
}

describe('event parsing', () => {
  const ctx = { txHash: 'abcdef', height: 100, timeMs: 1_729_411_200_123 };
  const swapAttrs = {
    _contract_address: PAIR,
    action: 'swap',
    offer_asset: 'uluna',
    ask_asset: OPZA,
    offer_amount: '1000000',
    return_amount: '20000000000',
  };

  it('extracts swaps on the pair only, with stable msg indexes', () => {
    const events: AbciEvent[] = [
      { type: 'message', attributes: [{ key: 'action', value: '/cosmwasm.wasm.v1.MsgExecuteContract' }] },
      wasm({ _contract_address: 'terra1router', action: 'execute_swap_operations' }),
      wasm(swapAttrs),
      wasm({ ...swapAttrs, _contract_address: 'terra1otherpair' }),
      wasm({ ...swapAttrs, offer_asset: OPZA, ask_asset: 'uluna', offer_amount: '5000000', return_amount: '250' }),
    ];
    const swaps = parseSwaps(events, ctx, PAIR, assets6);
    expect(swaps.map((s) => [s.msgIndex, s.side, s.txHash])).toEqual([
      [1, 'BUY', 'ABCDEF'],
      [3, 'SELL', 'ABCDEF'],
    ]);
    expect(swaps[0].price.toString()).toBe('0.00005');
  });

  it('decodes base64 attributes (Tendermint 0.34)', () => {
    const b = (s: string) => Buffer.from(s).toString('base64');
    const ev: AbciEvent = {
      type: 'wasm',
      attributes: Object.entries(swapAttrs).map(([k, v]) => ({ key: b(k), value: b(v) })),
    };
    const swaps = parseSwaps([ev], ctx, PAIR, assets6, 'auto');
    expect(swaps).toHaveLength(1);
    expect(swaps[0].baseQty.toString()).toBe('20000');
  });

  it('splits merged wasm events', () => {
    const merged: AbciEvent = {
      type: 'wasm',
      attributes: [...wasm(swapAttrs).attributes, ...wasm(swapAttrs).attributes],
    };
    expect(parseSwaps([merged], ctx, PAIR, assets6)).toHaveLength(2);
  });
});

describe('pool spot price', () => {
  it('reads astroport/terraswap pool reserves', () => {
    const pool = {
      assets: [
        { info: { token: { contract_addr: OPZA } }, amount: '500000000000' }, // 500,000 OPZA
        { info: { native_token: { denom: 'uluna' } }, amount: '25000000' }, // 25 LUNA
      ],
      total_share: '1',
    };
    expect(spotFromPool(pool, assets6)!.toString()).toBe('0.00005');
  });
  it('returns null when an asset is missing', () => {
    expect(spotFromPool({ assets: [] }, assets6)).toBeNull();
  });
});
