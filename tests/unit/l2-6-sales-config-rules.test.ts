import * as domain from "@off-r39x/domain";
import { describe, expect, it } from "vitest";

// PR-L2-6 C1 (G1): the pure rules of an Entry Ticket Offering change, SPEC-030 BR-SAL-008 (the capacity is never below held + committed)
// and BR-SAL-009 (the currency is one per Event; a change must equal one of the others). The functions are read from the package
// namespace by name (the names follow plan C3 packages/domain/src/sales-config.ts), so the file compiles before they exist; a
// missing export is a failure that names it. Pure values; no clock, network or database.

type CapacityRule = (capacity: number, held: number, committed: number) => boolean;
type CurrencyRule = (next: string, others: readonly string[]) => boolean;
const exported = domain as unknown as Record<string, unknown>;
const fn = <T>(name: string): T => {
  const value = exported[name];
  if (typeof value !== "function") throw new Error(`@off-r39x/domain does not export ${name} yet`);
  return value as T;
};
const capacityOk = (...args: Parameters<CapacityRule>) =>
  fn<CapacityRule>("isCapacityAtLeastReserved")(...args);
const currencyOk = (...args: Parameters<CurrencyRule>) =>
  fn<CurrencyRule>("isCurrencyChangeAllowed")(...args);

describe("TC-BR-SAL-008-001 isCapacityAtLeastReserved: capacity >= held + committed, in bigint (SPEC-030 BR-SAL-008, DI-030-004)", () => {
  it("TC-BR-SAL-008-001 the boundary: equal to held + committed is allowed, one below is not, above is", () => {
    expect(capacityOk(5, 3, 2)).toBe(true);
    expect(capacityOk(4, 3, 2)).toBe(false);
    expect(capacityOk(6, 3, 2)).toBe(true);
    expect(capacityOk(0, 0, 0)).toBe(true);
    expect(capacityOk(0, 1, 0)).toBe(false);
    expect(capacityOk(0, 0, 1)).toBe(false);
    expect(capacityOk(10, 10, 0)).toBe(true);
    expect(capacityOk(10, 0, 10)).toBe(true);
    expect(capacityOk(9, 0, 10)).toBe(false);
  });

  it("TC-BR-SAL-008-001 two counters near the int4 maximum are summed without overflow: 2,147,483,647 + 2,147,483,647 needs a capacity of 4,294,967,294, which a capacity of 2,147,483,647 is below", () => {
    const max = 2_147_483_647;
    expect(capacityOk(max, max, max)).toBe(false);
    expect(capacityOk(max, max, 0)).toBe(true);
    expect(capacityOk(max, 0, max)).toBe(true);
    expect(capacityOk(max, max, 1)).toBe(false);
  });
});

describe("TC-BR-SAL-009-001 isCurrencyChangeAllowed: the new currency equals one of the other sales settings (SPEC-030 BR-SAL-009, UCR-030-002)", () => {
  it("TC-BR-SAL-009-001 no other sales setting: any currency is allowed", () => {
    expect(currencyOk("JPY", [])).toBe(true);
    expect(currencyOk("USD", [])).toBe(true);
  });

  it("TC-BR-SAL-009-001 the others are all JPY: JPY is allowed, USD is not", () => {
    expect(currencyOk("JPY", ["JPY"])).toBe(true);
    expect(currencyOk("USD", ["JPY"])).toBe(false);
    expect(currencyOk("USD", ["JPY", "JPY", "JPY"])).toBe(false);
  });

  it("TC-BR-SAL-009-001 the others are mixed (a state the rule forbids): either present currency is allowed, so that the mix can be corrected one setting at a time; a third currency is not", () => {
    expect(currencyOk("JPY", ["JPY", "USD"])).toBe(true);
    expect(currencyOk("USD", ["JPY", "USD"])).toBe(true);
    expect(currencyOk("EUR", ["JPY", "USD"])).toBe(false);
  });
});
