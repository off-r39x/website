import { z } from "zod";
import { isoUtcTimestampSchema } from "./common.ts";

/**
 * SPEC-110 section 10 / section 46.1 item 3 (UCR-100-007): `expected_updated_at` of an admin content mutation. Only the canonical
 * instant `YYYY-MM-DDTHH:mm:ss.sssZ` of a real date is accepted; everything else is a 400 (the route turns a failure into
 * VALIDATION_FAILED). The value is not transformed: the request digest is of the string that was received.
 */
export const expectedUpdatedAtSchema = isoUtcTimestampSchema;

/** SPEC-110 section 46.1 item 1: the body of the publish / archive / restore-draft POSTs. No other key is accepted. */
export const publicationCommandRequestSchema = z.strictObject({
  expected_updated_at: expectedUpdatedAtSchema,
});
export type PublicationCommandRequest = z.infer<typeof publicationCommandRequestSchema>;

/**
 * SPEC-110 section 46.1 item 7: a text field of an FAQ or an Announcement. The value is trimmed (String.prototype.trim), then must
 * be well formed (no lone surrogate), 1 to `maxCodePoints` Unicode code points and hold no control character (Cc); U+000A is the
 * only one allowed, and only with `allowLineFeed`. The trimmed value is the output; nothing is cut, replaced or removed.
 * `maxCodePoints` that is not an integer of at least 1 is a programming error and throws when the schema is defined.
 */
export function publicContentTextSchema(options: {
  readonly maxCodePoints: number;
  readonly allowLineFeed: boolean;
}) {
  const { maxCodePoints, allowLineFeed } = options;
  if (!Number.isInteger(maxCodePoints) || maxCodePoints < 1)
    throw new RangeError("Invalid public content text option: maxCodePoints");
  const control = /\p{Cc}/u;
  return z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        // With the `u` flag a surrogate pair is one astral code point, so a code point of category Cs is a lone surrogate.
        .refine((value) => !/\p{Cs}/u.test(value))
        .refine((value) => {
          const length = [...value].length;
          return length >= 1 && length <= maxCodePoints;
        })
        .refine((value) => !control.test(allowLineFeed ? value.replaceAll("\n", "") : value)),
    );
}
