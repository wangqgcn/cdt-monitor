/**
 * Exact decimal sums for bill amounts (JS numbers would accumulate binary rounding errors).
 * Values are fixed-point BigInts with SCALE fractional digits.
 */
import { ApiError } from './errors.ts';

const SCALE = 12;
const FACTOR = 10n ** BigInt(SCALE);
const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

export type Money = Map<string, bigint>;

/** Parse "12.34", "1e-5", 3.5, "1,234.50" (when allowCommas) into fixed point. */
export function parseDecimal(value: unknown, allowCommas = false): bigint {
  let text = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : '';
  if (allowCommas) text = text.replaceAll(',', '');
  const match = DECIMAL_RE.exec(text);
  if (!match || (!match[2] && !match[3])) throw new ApiError('金额格式异常');
  const [, sign, intPart = '', fracPart = '', expPart] = match;
  const exponent = expPart ? Number(expPart) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 40) throw new ApiError('金额格式异常');
  // digits * 10^(exponent - fracPart.length), rescaled to SCALE (truncating beyond 12 places).
  const digits = BigInt((intPart + fracPart) || '0');
  const shift = SCALE + exponent - fracPart.length;
  const scaled = shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
  return sign === '-' ? -scaled : scaled;
}

/** Round half to even to 2 places, like Python's format(Decimal, '.2f'). */
export function format2(value: bigint): string {
  const unit = FACTOR / 100n;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  let cents = abs / unit;
  const rest = abs % unit;
  if (rest * 2n > unit || (rest * 2n === unit && cents % 2n === 1n)) cents += 1n;
  const text = `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
  return negative && cents !== 0n ? '-' + text : text;
}

export function sumMoney(items: unknown[]): Money {
  const totals: Money = new Map();
  for (const item of items) {
    const row = (item ?? {}) as Record<string, unknown>;
    const currency = row.Currency;
    if (!currency || typeof currency !== 'string') throw new ApiError('账单缺少币种');
    const value = parseDecimal(row.PretaxAmount);
    totals.set(currency, (totals.get(currency) ?? 0n) + value);
  }
  return totals;
}

export function moneyText(totals: Money, fallbackCurrency = 'USD'): string {
  const entries = totals.size ? [...totals.entries()] : [[fallbackCurrency, 0n] as [string, bigint]];
  return entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, value]) => `${format2(value)} ${currency}`)
    .join(' + ');
}
