// PR-L1-5c test harness for API-TKT-003 (SPEC-110 §33, UCR-110-035; SPEC-150 REL-REC-023; SPEC-100 §25, §43). Synthetic
// rows only, written by the setup identity (the administrator connection); the code under test runs as
// app_api_runtime. No QR payload, token or key is written in source (TST-TQR-001): tokens are built at run time from
// the synthetic keyring, and helpers return hashes and counts wherever an assertion could print a value.
// Nothing here is reachable from production code (production-no-tests).
import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { expect } from "vitest";
import { issueQrTokenMaterial, type QrKeyring } from "../../../packages/security/src/index.ts";
import { seedOffering } from "./order-release-fixtures.ts";
import { seedOrder, seedOwner, seedTicket } from "./owner-order-fixtures.ts";

export type QrTicketState = "VALID" | "USED" | "CANCELED" | "EXPIRED";
export type QrOwner = Awaited<ReturnType<typeof seedOwner>>;
export type QrTicket = {
  owner: QrOwner;
  ref: string;
  /** `app.entry_tickets.id`: the AEAD binding of the token material. */
  id: bigint;
};

/** A Ticket of an Entry Order of its own Offering (CONFIRMED and VALID unless stated otherwise). */
export async function seedQrTicket(
  admin: Client,
  eventId: string,
  options: {
    owner?: QrOwner;
    state?: QrTicketState;
    orderState?: "CONFIRMED" | "PREPARED" | "AWAITING_PAYMENT" | "CANCELED";
  } = {},
): Promise<QrTicket> {
  const owner = options.owner ?? (await seedOwner(admin));
  const offering = await seedOffering(admin, eventId, { capacity: 50, purchaseLimit: 10 });
  const order = await seedOrder(admin, {
    profile: owner,
    state: options.orderState ?? "CONFIRMED",
    entry: [{ offering, quantity: 1 }],
  });
  const ref = await seedTicket(admin, order, {
    itemId: order.entry[0]?.itemId as string,
    ordinal: 1,
    state: options.state ?? "VALID",
  });
  const id = (
    await admin.query("SELECT id::text AS id FROM app.entry_tickets WHERE public_ref = $1::uuid", [
      ref,
    ])
  ).rows[0].id as string;
  return { owner, ref, id: BigInt(id) };
}

export async function setTicketState(admin: Client, ticket: QrTicket, state: QrTicketState) {
  await admin.query("UPDATE app.entry_tickets SET state = $2 WHERE id = $1::bigint", [
    ticket.id.toString(),
    state,
  ]);
}

/** SHA-256 of a payload: what assertions compare, so that a failure never prints the payload. */
export const payloadHash = (payload: string): string =>
  createHash("sha256").update(payload, "utf8").digest("hex");

export type TokenDamage =
  | "AEAD_AUTHENTICATION_FAILED"
  | "MALFORMED_ENVELOPE"
  | "LOOKUP_DIGEST_MISMATCH";

/** The stored columns of a token, damaged as a REL-REC-023 condition. */
export function damagedMaterial(
  material: {
    lookupDigest: Uint8Array;
    protectedTokenMaterial: Uint8Array;
  },
  damage: TokenDamage,
): { lookupDigest: Buffer; protectedTokenMaterial: Buffer } {
  const lookupDigest = Buffer.from(material.lookupDigest);
  let protectedTokenMaterial = Buffer.from(material.protectedTokenMaterial);
  if (damage === "AEAD_AUTHENTICATION_FAILED") {
    const last = protectedTokenMaterial.length - 1;
    protectedTokenMaterial.writeUInt8(protectedTokenMaterial.readUInt8(last) ^ 0x01, last);
  }
  if (damage === "MALFORMED_ENVELOPE")
    protectedTokenMaterial = protectedTokenMaterial.subarray(0, 20);
  if (damage === "LOOKUP_DIGEST_MISMATCH")
    return { lookupDigest: randomBytes(32), protectedTokenMaterial };
  return { lookupDigest, protectedTokenMaterial };
}

/**
 * An ACTIVE token of the Ticket, issued with `keyring` (its current version) as the application would, optionally
 * damaged or bound to another Ticket, or with another stored key version. Returns the hash of the payload.
 */
export async function seedEntryToken(
  admin: Client,
  ticket: QrTicket,
  keyring: QrKeyring,
  options: { damage?: TokenDamage; boundTo?: bigint; storedKeyVersion?: number } = {},
): Promise<{ hash: string }> {
  const issued = issueQrTokenMaterial(keyring, {
    purpose: "ENTRY",
    ticketInternalId: options.boundTo ?? ticket.id,
  });
  const stored = options.damage
    ? damagedMaterial(issued, options.damage)
    : {
        lookupDigest: Buffer.from(issued.lookupDigest),
        protectedTokenMaterial: Buffer.from(issued.protectedTokenMaterial),
      };
  await admin.query(
    `INSERT INTO app.qr_tokens(format_version, purpose, entry_ticket_id, lifecycle_state, lookup_digest,
                               protected_token_material, protection_key_version)
     VALUES ('r39x1', 'ENTRY', $1::bigint, 'ACTIVE', $2, $3, $4)`,
    [
      ticket.id.toString(),
      stored.lookupDigest,
      stored.protectedTokenMaterial,
      options.storedKeyVersion ?? issued.protectionKeyVersion,
    ],
  );
  return { hash: payloadHash(issued.payload) };
}

export async function revokeActiveToken(admin: Client, ticket: QrTicket): Promise<void> {
  await admin.query(
    `UPDATE app.qr_tokens SET lifecycle_state = 'REVOKED', revoked_at = now()
      WHERE entry_ticket_id = $1::bigint AND lifecycle_state = 'ACTIVE'`,
    [ticket.id.toString()],
  );
}

export async function tokenCounts(
  admin: Client,
  ticket: QrTicket,
): Promise<{ active: number; revoked: number }> {
  const row = (
    await admin.query(
      `SELECT count(*) FILTER (WHERE lifecycle_state = 'ACTIVE')::int AS active,
              count(*) FILTER (WHERE lifecycle_state = 'REVOKED')::int AS revoked
         FROM app.qr_tokens WHERE entry_ticket_id = $1::bigint`,
      [ticket.id.toString()],
    )
  ).rows[0] as { active: number; revoked: number };
  return row;
}

/** A hash of every Token row of the Ticket, the row version included: equal means no row was added or rewritten. */
export async function tokenFingerprint(admin: Client, ticket: QrTicket): Promise<string> {
  return (
    await admin.query(
      `SELECT coalesce(md5(string_agg(q.xmin::text || ':' || q.ctid::text || ':' || q::text, '|' ORDER BY q.id)),
                       'empty') AS digest
         FROM app.qr_tokens q WHERE q.entry_ticket_id = $1::bigint`,
      [ticket.id.toString()],
    )
  ).rows[0].digest as string;
}

export const storedKeyVersionOf = async (admin: Client, ticket: QrTicket): Promise<number> =>
  (
    await admin.query(
      `SELECT protection_key_version AS v FROM app.qr_tokens
        WHERE entry_ticket_id = $1::bigint AND lifecycle_state = 'ACTIVE'`,
      [ticket.id.toString()],
    )
  ).rows[0].v as number;

export const TQR_REASON = "TQR_TOKEN_CORRELATION_INCONSISTENT";
export const tqrDedupeKey = (ticketRef: string, epoch: number) =>
  `r150:${TQR_REASON}:entry_ticket:${ticketRef}:epoch-${epoch}`;

export type TqrCase = {
  dedupe_key: string;
  reason_code: string;
  details: unknown;
  resolved: boolean;
  case_ref: string;
  /** Target columns other than entry_ticket_id that are set (REL-REC-023: none). */
  other_targets: number;
};

/** The Cases that name the Ticket, oldest first. */
export async function casesOf(admin: Client, ticket: QrTicket): Promise<TqrCase[]> {
  return (
    await admin.query(
      `SELECT dedupe_key, reason_code, details, resolved_at IS NOT NULL AS resolved, public_ref::text AS case_ref,
              num_nonnulls(order_id, checkout_attempt_id, payment_binding_id, refund_record_id, karaoke_slot_id,
                           karaoke_hold_id, karaoke_reservation_id, karaoke_ticket_id, goods_order_item_id,
                           auth_subject) AS other_targets
         FROM app.consistency_review_cases WHERE entry_ticket_id = $1::bigint ORDER BY id`,
      [ticket.id.toString()],
    )
  ).rows as TqrCase[];
}

export async function resolveCases(admin: Client, ticket: QrTicket): Promise<void> {
  await admin.query(
    "UPDATE app.consistency_review_cases SET resolved_at = now() WHERE entry_ticket_id = $1::bigint AND resolved_at IS NULL",
    [ticket.id.toString()],
  );
}

/**
 * The places of the app schema where a secret is readable: `table` for every table that holds one of the needles in any
 * column (bytea columns as hex and base64 of their bytes, everything else as text). The needles themselves are never
 * returned.
 */
export async function tablesHoldingPayload(
  admin: Client,
  payloads: readonly string[],
): Promise<string[]> {
  expect(payloads.length, "payloads to look for").toBeGreaterThan(0);
  const needles = payloads.flatMap((payload) => {
    const token = payload.slice(payload.lastIndexOf(".") + 1);
    const raw = Buffer.from(token, "base64url");
    const textual = [payload, token, raw.toString("base64"), raw.toString("hex")];
    // A secret kept as bytes shows as its hex in the text form of a bytea column.
    return [
      ...textual,
      Buffer.from(payload, "utf8").toString("hex"),
      Buffer.from(token, "utf8").toString("hex"),
      Buffer.from(payload, "utf8").toString("base64"),
    ];
  });
  const tables = (
    await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename")
  ).rows as { tablename: string }[];
  const found: string[] = [];
  for (const { tablename } of tables) {
    const quoted = `app."${tablename.replaceAll('"', '""')}"`;
    const rows = (await admin.query(`SELECT t::text AS row FROM ${quoted} t`)).rows as {
      row: string;
    }[];
    if (rows.some(({ row }) => needles.some((needle) => row.includes(needle))))
      found.push(tablename);
  }
  return found;
}
