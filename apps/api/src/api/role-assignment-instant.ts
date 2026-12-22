// API-ADM-ROL-001 / API-QRY-005 (SPEC-110 §48, plan v1.2 F-1): the canonical form of the two date filters. `granted_from` is
// rounded up and `granted_to` is rounded down to the microsecond (the precision of `granted_at`) and written as UTC with six
// fractional digits, so one instant has one string for the cursor binding and for the database comparison. The arithmetic is on
// the text and on whole seconds, never on a Date millisecond, so no digit below the millisecond is lost.
const WIRE_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

export type InstantRounding = "up" | "down";

/**
 * Canonical `YYYY-MM-DDTHH:MM:SS.ffffffZ` of a UTC `Z` datetime that roleAssignmentListQuerySchema already accepted (any
 * number of fractional digits). Undefined stays undefined. A string of another form throws: the schema should have refused it.
 */
export function canonicalInstant(
  value: string | undefined,
  rounding: InstantRounding,
): string | undefined {
  if (value === undefined) return undefined;
  const match = WIRE_INSTANT.exec(value);
  const seconds = match?.[1];
  if (!seconds) throw new Error("Not a UTC instant");
  const fraction = match[2] ?? "";
  const micro = fraction.slice(0, 6).padEnd(6, "0");
  const excess = /[1-9]/.test(fraction.slice(6));
  let wholeSeconds = seconds;
  let microsecond = Number(micro);
  if (excess && rounding === "up") {
    microsecond += 1;
    if (microsecond === 1_000_000) {
      microsecond = 0;
      const next = new Date(`${seconds}Z`);
      next.setUTCSeconds(next.getUTCSeconds() + 1);
      wholeSeconds = next.toISOString().slice(0, 19);
    }
  }
  return `${wholeSeconds}.${String(microsecond).padStart(6, "0")}Z`;
}
