// SPEC-110 §18.1 / API-IDM-004: the minimal transaction of an Operation that succeeds without a
// business update (a NOOP success). It writes the replay record only, in its own transaction, and
// makes no external call (DEV-DB-010). An Operation that does change business rows claims inside its
// own business transaction instead (see `claimTransportIdempotency`).
import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { isDatabaseTemporaryFailure, typeDirectQueryFailure } from "../errors.ts";
import {
  claimTransportIdempotency,
  setTransportIdempotencyResult,
  type TransportIdempotencyClaimInput,
  type TransportIdempotencyResult,
} from "../idempotency-records.ts";
import { logDirectQueryFailure } from "../observability.ts";
import { transaction } from "../transaction.ts";

export type TransportIdempotencyRecordWithoutUpdate =
  | { status: "recorded" }
  | { status: "replay"; result: TransportIdempotencyResult | null }
  | { status: "reused" }
  | { status: "commit_unknown" }
  | { status: "unavailable" };

/**
 * Records `result` for the claim on its own transaction. `replay` and `reused` are the decisions of
 * `claimTransportIdempotency` (nothing is written). `commit_unknown` is a lost COMMIT answer: the
 * record may exist, and the caller's retry with the same key resolves it as a replay. A database
 * failure that `transaction()` classifies as temporary is `unavailable` (503).
 */
export async function recordTransportIdempotencyWithoutBusinessUpdate(
  pool: Pool,
  input: TransportIdempotencyClaimInput,
  result: TransportIdempotencyResult,
): Promise<TransportIdempotencyRecordWithoutUpdate> {
  try {
    const done = await transaction(
      pool,
      async (client): Promise<TransportIdempotencyRecordWithoutUpdate> => {
        const claim = await claimTransportIdempotency(client, input);
        if (claim.status === "first") {
          await setTransportIdempotencyResult(client, claim.handle, result);
          return { status: "recorded" };
        }
        return claim.status === "replay"
          ? { status: "replay", result: claim.result }
          : { status: "reused" };
      },
      { queryName: "idempotency.record_without_business_update" },
    );
    return done.status === "committed" ? done.value : { status: "commit_unknown" };
  } catch (error) {
    if (isDatabaseTemporaryFailure(error)) return { status: "unavailable" };
    throw error;
  }
}

export type TransportIdempotencyRead =
  | { status: "none" }
  | { status: "replay" }
  | { status: "reused" }
  | { status: "unavailable" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPERATION_ID = /^API-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const READ_QUERY = "idempotency.read_record";
const READ_STATEMENT = `
  SELECT r.request_digest = $4::bytea AS same_request
  FROM app.idempotency_records r
  JOIN app.business_profiles p ON p.id = r.principal_profile_id
  WHERE p.public_ref = $1::uuid AND r.operation_id = $2 AND r.key_digest = $3::bytea
    AND r.expires_at > transaction_timestamp()`;

const isDigest = (value: unknown): value is Uint8Array =>
  value instanceof Uint8Array && value.length === 32;

/**
 * SPEC-110 section 30 step 1 / API-IDM-006: reads the replay record of the key in ONE autocommit statement, with no
 * lock and no write, and says whether it would be a replay (same request digest) or a reuse (another one). A record
 * whose `expires_at` has passed is not a record (`none`, API-IDM-008). It decides nothing by itself: the writing
 * transaction claims the record again under its own lock. A temporary database failure is `unavailable`.
 */
export async function readTransportIdempotency(
  pool: Pool,
  input: TransportIdempotencyClaimInput,
): Promise<TransportIdempotencyRead> {
  if (typeof input !== "object" || input === null)
    throw new Error("Invalid transport idempotency field: input");
  const { principalProfileRef, operationId, keyDigest, requestDigest } = input;
  if (typeof principalProfileRef !== "string" || !UUID.test(principalProfileRef))
    throw new Error("Invalid transport idempotency field: principalProfileRef");
  if (typeof operationId !== "string" || !OPERATION_ID.test(operationId))
    throw new Error("Invalid transport idempotency field: operationId");
  if (!isDigest(keyDigest)) throw new Error("Invalid transport idempotency field: keyDigest");
  if (!isDigest(requestDigest))
    throw new Error("Invalid transport idempotency field: requestDigest");
  const startedAt = performance.now();
  try {
    const result = await pool.query<{ same_request: boolean }>(READ_STATEMENT, [
      principalProfileRef,
      operationId,
      Buffer.from(keyDigest),
      Buffer.from(requestDigest),
    ]);
    const row = result.rows[0];
    if (row === undefined) return { status: "none" };
    return { status: row.same_request ? "replay" : "reused" };
  } catch (error) {
    const typed = typeDirectQueryFailure(error);
    logDirectQueryFailure(pool, typed, { queryName: READ_QUERY, startedAt });
    if (isDatabaseTemporaryFailure(typed)) return { status: "unavailable" };
    throw error;
  }
}
