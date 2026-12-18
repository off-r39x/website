// SPEC-030 BR-SAL-010 (sale name) and BR-SAL-011 (amount limit), UCR-030-005 / UCR-030-006.
// Pure rules shared by the purchase start, the initial data input and the Stripe Adapter; no external or
// framework import.

const SALE_NAME_MAX_CODE_POINTS = 200;

/** BR-SAL-011: a unit price, a line total and an order total are 0..99,999,999 (smallest currency unit). */
export const SALE_AMOUNT_LIMIT = 99_999_999n;

// With the `u` flag a lone surrogate is read as its own code point of General Category Cs, while a
// correctly paired surrogate is one supplementary code point (same judgement as normalizeDisplayName).
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL = /\p{Cc}/u;

/**
 * BR-SAL-010: the value has no leading or trailing character that ECMAScript `trim()` removes, is
 * well-formed, has no Cc character, and is 1..200 code points. No Unicode normalization is applied and
 * the value is never repaired here.
 */
export function isSaleName(value: string): boolean {
  if (value !== value.trim()) return false;
  if (LONE_SURROGATE.test(value)) return false;
  if (CONTROL.test(value)) return false;
  const length = [...value].length;
  return length >= 1 && length <= SALE_NAME_MAX_CODE_POINTS;
}

/** Entry point form: `trim()`, then the trimmed value when it satisfies BR-SAL-010, otherwise null. */
export function normalizeSaleName(input: string): string | null {
  const trimmed = input.trim();
  return isSaleName(trimmed) ? trimmed : null;
}

/** BR-SAL-011: 0 <= amount <= 99,999,999. */
export function isWithinSaleAmountLimit(amount: bigint): boolean {
  return amount >= 0n && amount <= SALE_AMOUNT_LIMIT;
}

/** Exact sum of unit amount x quantity as BigInt (never Number). */
export function saleTotal(
  lines: readonly { readonly unitAmount: bigint; readonly quantity: bigint }[],
): bigint {
  let total = 0n;
  for (const line of lines) total += line.unitAmount * line.quantity;
  return total;
}
