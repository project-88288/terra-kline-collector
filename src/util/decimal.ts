import DecimalLib from 'decimal.js';

/**
 * Project-wide Decimal constructor. 80 significant digits is far beyond any
 * on-chain amount (u128 has 39 digits), so no rounding occurs in arithmetic;
 * rounding only happens when we deliberately format to N decimal places.
 */
export const Decimal = DecimalLib.clone({
  precision: 80,
  rounding: DecimalLib.ROUND_HALF_UP,
  toExpNeg: -100,
  toExpPos: 100,
});
export type Decimal = InstanceType<typeof Decimal>;

export const ZERO = new Decimal(0);

const INT_RE = /^\d+$/;

/** Convert an on-chain integer amount string (e.g. "1234500") to a human amount using `decimals`. */
export function fromBaseUnits(raw: string, decimals: number): Decimal {
  if (typeof raw !== 'string' || !INT_RE.test(raw)) {
    throw new Error(`Invalid on-chain amount: ${String(raw)}`);
  }
  return new Decimal(raw).div(new Decimal(10).pow(decimals));
}

/** Fixed-point string, e.g. fmt(0.0001, 8) -> "0.00010000". */
export function fmt(d: Decimal, dp: number): string {
  return d.toFixed(dp);
}

/** String for MySQL DECIMAL(36,18). */
export function toDb(d: Decimal): string {
  return d.toFixed(18);
}

export function maxD(a: Decimal, b: Decimal): Decimal {
  return a.gte(b) ? a : b;
}
export function minD(a: Decimal, b: Decimal): Decimal {
  return a.lte(b) ? a : b;
}
