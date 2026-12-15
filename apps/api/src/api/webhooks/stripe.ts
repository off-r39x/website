import { createHash } from "node:crypto";
import type { PaymentWebhookVerifier, VerifiedWebhook } from "@off-r39x/application";
import {
  type createWebhookReceiptRepository,
  isDatabaseTemporaryFailure,
  type ReceiptVersion,
} from "@off-r39x/db";
import type { Context } from "hono";
import { z } from "zod";
import type { ApiEnvironment } from "../failure.ts";
import { errorResponse, successResponse } from "../respond.ts";

// API-WHK-001, the intake boundary of the Stripe Webhook (SPEC-070 section 17.1 steps 1-4, SPEC-110 section 32 steps 1-10).
// PR-L1-4a only: the route is NOT registered here (PR-L1-4c mounts it, removes the 64 KiB bodyLimit for this path and
// supplies the dispatch). The order is fixed and each step stops the next:
//   1. read the raw body up to 1 MiB (413 before anything else; SEC-PAY-005, SEC-API-014),
//   2. verify the signature over the raw bytes, with the rotation overlap (400 WEBHOOK_SIGNATURE_INVALID, no database
//      access; SEC-PAY-007, SEC-KEY-007, REL-WHK-001, PAY-WHK-005, DEV-API-008; SPEC-110 section 32 steps 3-4),
//   3. the stage 2 hook (SPEC-110 section 24.1 and section 32 "Rate limit", SEC-ABU-030): after a verified signature and
//      before the checks of step 5, so that a correctly signed request that step 5 refuses consumes the global counter
//      and an invalid signature does not,
//   4. the checks of section 32 step 5: JSON, the shape of a provider event, a top-level account that is present, the
//      Stripe mode (400 WEBHOOK_SIGNATURE_INVALID, no database access; SEC-PAY-011, SEC-PAY-012, SPEC-070 section 8 /
//      UCR-070-003: no Stripe Connect, so stripe_account_id is always null),
//   5. resolve the Receipt of the verified Event ID (PAY-WHK-007),
//   6. for a RECEIVED Receipt that this request did not create, try the takeover of SPEC-110 section 32 step 9: when its
//      conditional UPDATE changes no row (the Receipt was updated within 8 seconds, or a parallel request took it over)
//      the answer is 503 TEMPORARY_UNAVAILABLE and nothing is dispatched (PAY-WHK-008, PAY-IDM-003, section 32.2), and
//   7. hand a new, taken-over or FAILED_RETRYABLE Event to the injected dispatch with the Receipt's updated_at, the
//      condition of the finalisation of section 32 step 16 (PR-L1-4b); a PROCESSED / IGNORED / REVIEW_REQUIRED duplicate
//      does no business work and is a 200 (PAY-WHK-008, section 32.2).
// A Receipt that cannot be saved, read or taken over because of a temporary database failure is a 5xx so that Stripe
// retries (REL-WHK-003).
// The raw body, the signature header, the secrets and the snapshot are never logged, stored or returned (DEV-API-009,
// OBS-WHK-001, SEC-PII-007): after the digest is taken the bytes are no longer referenced.

type AppContext = Context<ApiEnvironment>;

/** SPEC-110 section 13, SEC-PAY-005: the Webhook body is at most 1 MiB; a larger one is 413. */
export const STRIPE_WEBHOOK_BODY_LIMIT = 1_048_576;

export type StripeWebhookDelivery = {
  readonly event: VerifiedWebhook;
  /**
   * The Receipt as this request holds it: RECEIVED and created (this request inserted it), RECEIVED and not created
   * (this request took it over, SPEC-110 section 32 step 9), or FAILED_RETRYABLE (reprocessed, step 10).
   */
  readonly receipt: {
    readonly stripeEventId: string;
    readonly state: "RECEIVED" | "FAILED_RETRYABLE";
    readonly created: boolean;
    /**
     * The Receipt's updated_at as the creation, the takeover or the read returned it (UTC text, microseconds): with
     * `state`, the condition of the finalisation of SPEC-110 section 32 step 16.
     */
    readonly updatedAt: ReceiptVersion;
  };
};

export type StripeWebhookIntakeDependencies = {
  readonly verifier: PaymentWebhookVerifier;
  readonly receipts: Pick<
    ReturnType<typeof createWebhookReceiptRepository>,
    "resolve" | "takeOver"
  >;
  /** The business handling and the section 32.2 answer: PR-L1-4c. */
  readonly dispatch: (c: AppContext, delivery: StripeWebhookDelivery) => Promise<Response>;
  /**
   * Webhook stage 2 (SPEC-110 section 24.1 and section 32 "Rate limit", SEC-ABU-030): after a verified signature, before
   * the checks of step 5 and before the database. It gets no Event: none is checked yet. A Response ends the request.
   */
  readonly afterVerification?: (c: AppContext) => Promise<Response | undefined>;
};

class BodyTooLarge extends Error {}

/** The raw bytes of the request, read from the stream and abandoned as soon as the total passes the limit. */
async function readRawBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > STRIPE_WEBHOOK_BODY_LIMIT)
    throw new BodyTooLarge();
  const body = request.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > STRIPE_WEBHOOK_BODY_LIMIT) throw new BodyTooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

const temporary = (error: unknown): boolean => isDatabaseTemporaryFailure(error);

export function createStripeWebhookIntake(
  deps: StripeWebhookIntakeDependencies,
): (c: AppContext) => Promise<Response> {
  return async (c) => {
    let bytes: Uint8Array;
    try {
      bytes = await readRawBody(c.req.raw);
    } catch (error) {
      if (error instanceof BodyTooLarge) return errorResponse(c, "PAYLOAD_TOO_LARGE");
      throw error;
    }

    const signed = deps.verifier.verifySignature(bytes, c.req.header("Stripe-Signature") ?? "");
    // The refusal record is the verifier's; the intake adds none, and nothing reaches the database.
    if (signed === null) return errorResponse(c, "WEBHOOK_SIGNATURE_INVALID");

    if (deps.afterVerification) {
      const answer = await deps.afterVerification(c);
      if (answer) return answer;
    }

    // Section 32 step 5, after stage 2: the verifier writes the one refusal record, nothing reaches the database.
    const event = signed.readEvent();
    if (event === null) return errorResponse(c, "WEBHOOK_SIGNATURE_INVALID");

    const payloadSha256 = createHash("sha256").update(bytes).digest();

    let resolved: Awaited<ReturnType<StripeWebhookIntakeDependencies["receipts"]["resolve"]>>;
    try {
      resolved = await deps.receipts.resolve({
        stripeEventId: event.id,
        eventType: event.type,
        stripeObjectId: event.objectId,
        stripeAccountId: event.account,
        livemode: event.livemode,
        payloadSha256,
        canonicalSnapshot: event.snapshot,
      });
    } catch (error) {
      // REL-WHK-003: a Receipt that could not be saved is a 5xx; Stripe resends. Nothing of the exception is returned.
      return errorResponse(c, temporary(error) ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR");
    }
    // An unknown COMMIT outcome converges on the same row when Stripe resends (the Event ID is unique).
    if (resolved.status === "commit_unknown") return errorResponse(c, "DATABASE_TEMPORARY_FAILURE");

    const receipt = resolved.value;
    if (receipt.kind === "created")
      return await deps.dispatch(c, {
        event,
        receipt: {
          stripeEventId: event.id,
          state: "RECEIVED",
          created: true,
          updatedAt: receipt.updatedAt,
        },
      });
    switch (receipt.processingState) {
      case "PROCESSED":
      case "IGNORED":
      // SPEC-110 section 32.2: a REVIEW_REQUIRED Receipt is a 200; a resend of the same Event alone does not resolve it.
      case "REVIEW_REQUIRED":
        return successResponse(c, z.strictObject({}), {});
      case "FAILED_RETRYABLE":
        return await deps.dispatch(c, {
          event,
          receipt: {
            stripeEventId: event.id,
            state: "FAILED_RETRYABLE",
            created: false,
            updatedAt: receipt.updatedAt,
          },
        });
      case "RECEIVED":
        return await takeOver(c, event);
    }
  };

  /** SPEC-110 section 32 step 9: only the request whose conditional UPDATE changed the row continues. */
  async function takeOver(c: AppContext, event: VerifiedWebhook): Promise<Response> {
    let attempt: Awaited<ReturnType<StripeWebhookIntakeDependencies["receipts"]["takeOver"]>>;
    try {
      attempt = await deps.receipts.takeOver(event.id);
    } catch (error) {
      return errorResponse(c, temporary(error) ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR");
    }
    // An unknown COMMIT outcome leaves the Receipt RECEIVED either way: a later resend tries the takeover again.
    if (attempt.status === "commit_unknown") return errorResponse(c, "DATABASE_TEMPORARY_FAILURE");
    // Updated within 8 seconds, or taken over by a parallel request: no business work, Stripe resends (section 32.2).
    if (attempt.value.kind === "not_taken_over") return errorResponse(c, "TEMPORARY_UNAVAILABLE");
    return await deps.dispatch(c, {
      event,
      receipt: {
        stripeEventId: event.id,
        state: "RECEIVED",
        created: false,
        updatedAt: attempt.value.updatedAt,
      },
    });
  }
}
