// API-ADM-ROL-001 / API-QRY-005 (SPEC-110 §48.3, UCR-110-025): the canonical form of the two date filters. `granted_from` is
// rounded up and `granted_to` is rounded down to the microsecond (the precision of `granted_at`) and written as UTC with six
// fractional digits, so one instant has one string for the cursor binding and for the database comparison. The arithmetic is on
// the text and on whole seconds, never on a Date millisecond, so no digit below the millisecond is lost.
//
// Every instant the schema accepts is a bound (UCR-110-025 item 5: no 400 for seven or more fractional digits, the comparison
// kept for every instant the database holds): year 0000 (1 BC in the proleptic Gregorian calendar) stays as written, and the
// round-up of 9999-12-31T23:59:59.999999x carries into 10000-01-01T00:00:00.000000Z, the one canonical value with five year
// digits. PostgreSQL holds both; the store writes them in its own input form (postgresInstant in @off-r39x/db).
const WIRE_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/;

export type InstantRounding = "up" | "down";

/** The next whole second of `YYYY-MM-DDTHH:MM:SS` (years 0000 to 9999), with at least four year digits. */
function nextSecond(seconds: string): string {
  const next = new Date(`${seconds}Z`);
  next.setUTCSeconds(next.getUTCSeconds() + 1);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${String(next.getUTCFullYear()).padStart(4, "0")}-${two(next.getUTCMonth() + 1)}-${two(next.getUTCDate())}` +
    `T${two(next.getUTCHours())}:${two(next.getUTCMinutes())}:${two(next.getUTCSeconds())}`
  );
}

/**
 * Canonical `YYYY-MM-DDTHH:MM:SS.ffffffZ` of a UTC `Z` datetime that roleAssignmentListQuerySchema already accepted (any
 * number of fractional digits). Undefined stays undefined. A string of another form throws: the schema should have refused it.
 * The result is 0000-01-01T00:00:00.000000Z to 10000-01-01T00:00:00.000000Z (the latter only from a round-up).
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
      wholeSeconds = nextSecond(seconds);
    }
  }
  return `${wholeSeconds}.${String(microsecond).padStart(6, "0")}Z`;
}
