// SPEC-110 §10 (an instant of a response is milliseconds, years 0001..9999), §48.1 API-ADM-ENT-SALES-001 / 002 / 003 (PR-L2-6,
// plan v1.11 D-11): the wire text of the Offering's instants is made by the shared helpers of packages/db/src/updated-at.ts only,
// which read an instant outside the range as 'out-of-range'. A hand-written to_char turns a BC year into an AD year. The behaviour
// itself is TC-API-ADM-ENT-SALES-001-003 / 002-003 / 003-033 / 034 (tests/db/l2-6-entry-sales-out-of-range.test.ts).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const SOURCE = new URL(
  "../../packages/db/src/transactions/entry-offerings-admin.ts",
  import.meta.url,
);

describe("TC-API-ADM-ENT-SALES-003-035 the Offering repository makes its instant texts with the shared helpers only (SPEC-110 §10, §48.1)", () => {
  it("TC-API-ADM-ENT-SALES-003-035 the source has no to_char of its own and imports timestampWireSql and timestampMicrosecondSql from ../updated-at.ts", async () => {
    const source = await readFile(SOURCE, "utf8");
    expect.soft(source).not.toContain("to_char");
    const imported = [
      ...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\.\/updated-at\.ts"/g),
    ].flatMap((match) => (match[1] ?? "").split(",").map((name) => name.trim()));
    expect(imported).toEqual(
      expect.arrayContaining(["timestampWireSql", "timestampMicrosecondSql"]),
    );
  });
});
