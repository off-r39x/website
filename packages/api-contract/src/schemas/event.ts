import { z } from "zod";
import { expectedUpdatedAtSchema } from "./admin-content-common.ts";
import { isoUtcTimestampSchema } from "./common.ts";
import { publicEventSchema } from "./public.ts";

// A stored time in a response: SPEC-110 §41 API-ADM-READ-004 item 1 limits it to the years 0001-9999. The shared
// isoUtcTimestampSchema is left as it is, because a request's `expected_updated_at` in year 0000 is a 409 (UCR-110-030), not a 400.
const storedTimestampSchema = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

/**
 * API-ADM-CNT-001 / 002: the Event's eleven items. It checks form and invariants only (SPEC-110 §41 API-ADM-READ-004): the writing
 * rules of the text fields are not applied to a stored value, so an Administrator can see and correct it.
 */
export const adminEventSchema = publicEventSchema.extend({
  name: z.string().min(1),
  starts_at: storedTimestampSchema.nullable(),
  ends_at: storedTimestampSchema.nullable(),
  updated_at: storedTimestampSchema,
});
export type AdminEvent = z.infer<typeof adminEventSchema>;

/** The query of both Operations: no parameter. */
export const adminEventQuerySchema = z.strictObject({});

// A text the database can store: no lone surrogate (with the `u` flag a surrogate pair is one code point) and no U+0000.
// Nothing is trimmed, normalised or sanitized (UCR-110-030).
const eventText = z.string().refine((value) => !/\p{Cs}/u.test(value) && !value.includes("\u0000"));

// An Event time the database can store: the canonical instant in the years 0001-9999. PostgreSQL `timestamptz` has no year 0000,
// so that year is a 400 rather than a failed write (UCR-110-030).
// SPEC-030 BR-EVT-006 (UCR-030-008, API-ADM-CNT-002 Name): the Event name holds no CR (U+000D) and no LF (U+000A); a
// violation is 400 VALIDATION_FAILED and is never removed or replaced. Other characters are not judged here. The same
// condition is the domain rule isSingleLineEventName (this package does not depend on @off-r39x/domain). The database
// CHECK ck_events_name_single_line (SPEC-100 section 13.1), the last line of defence, comes in a later migration that is
// released after this validation (SPEC-180 INF-RBK-002: the previous API must not meet the new CHECK).
const eventName = eventText.min(1).refine((value) => !/[\r\n]/.test(value));

const eventTime = isoUtcTimestampSchema.refine((value) => !value.startsWith("0000-"));

/**
 * API-ADM-CNT-002 (SPEC-110 §46, UCR-110-030): a partial update. Null clears a nullable field and the empty string is kept; at least
 * one edit field is required, and both times, when both are non-null, must be in order.
 */
export const adminEventUpdateRequestSchema = z
  .strictObject({
    name: eventName.optional(),
    summary: eventText.nullable().optional(),
    starts_at: eventTime.nullable().optional(),
    ends_at: eventTime.nullable().optional(),
    venue_name: eventText.nullable().optional(),
    venue_details: eventText.nullable().optional(),
    access_information: eventText.nullable().optional(),
    participant_notices: eventText.nullable().optional(),
    expected_updated_at: expectedUpdatedAtSchema.optional(),
  })
  // The canonical instants have one fixed width, so the strings order as the instants do.
  .refine((body) => !body.starts_at || !body.ends_at || body.starts_at < body.ends_at)
  .refine((body) => Object.keys(body).some((key) => key !== "expected_updated_at"));
export type AdminEventUpdateRequest = z.infer<typeof adminEventUpdateRequestSchema>;
