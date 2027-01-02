// SPEC-030 BR-SAL-008 (an Entry Ticket Offering's capacity is never below what is already reserved) and BR-SAL-009 (one currency per
// Event). Pure rules of an administrator's change of a sales setting (SPEC-110 section 48.1); no external or framework import.

/**
 * BR-SAL-008: `capacity >= held + committed`. The sum is taken as BigInt so that two int4 counters near their maximum cannot overflow.
 * The arguments are integers (the caller reads the counters of the locked row).
 */
export function isCapacityAtLeastReserved(
  capacity: number,
  held: number,
  committed: number,
): boolean {
  return BigInt(capacity) >= BigInt(held) + BigInt(committed);
}

/**
 * BR-SAL-009: the new currency must equal one of the currencies the Event's other sales settings already have. With no other sales
 * setting every currency is allowed. A mixed state (which the rule forbids) accepts either present currency, so that it can be
 * corrected one setting at a time.
 */
export function isCurrencyChangeAllowed(next: string, others: readonly string[]): boolean {
  return others.length === 0 || others.includes(next);
}
