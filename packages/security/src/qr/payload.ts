export const QR_FORMAT_VERSION = "r39x1";
export const QR_RAW_BYTES = 32;
const PAYLOAD_LENGTH = 53;
export type QrPurpose = "ENTRY" | "KARAOKE";
const MARKERS: Record<QrPurpose, string> = { ENTRY: "ent", KARAOKE: "krk" };

export function isQrPurpose(value: unknown): value is QrPurpose {
  return value === "ENTRY" || value === "KARAOKE";
}

export function formatQrPayload(purpose: QrPurpose, raw: Uint8Array): string {
  return `${QR_FORMAT_VERSION}.${MARKERS[purpose]}.${Buffer.from(raw).toString("base64url")}`;
}

/** SPEC-080 section 20 steps 1-6 (TQR-TOK-003, SEC-QR-004). Never throws; returns no failure reason. */
export function parseQrPayload(
  input: unknown,
): { ok: true; purpose: QrPurpose; payload: string } | { ok: false } {
  // SEC-API-016: bound the length before any pattern or HMAC work.
  if (typeof input !== "string" || input.length > PAYLOAD_LENGTH) return { ok: false };
  const parts = input.split(".");
  const [version, marker, token] = parts;
  if (parts.length !== 3 || version !== QR_FORMAT_VERSION || token === undefined)
    return { ok: false };
  const purpose = (Object.keys(MARKERS) as QrPurpose[]).find((p) => MARKERS[p] === marker);
  if (purpose === undefined || !/^[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false };
  const decoded = Buffer.from(token, "base64url");
  if (decoded.length !== QR_RAW_BYTES || decoded.toString("base64url") !== token)
    return { ok: false };
  return { ok: true, purpose, payload: input };
}
