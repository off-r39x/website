// PR-L1-3c test harness for API-CHK-001 and the Checkout activator of a purchase start on a real PostgreSQL 17 (SPEC-110 §28, §29,
// SPEC-100 §20-§21, §46-§49, SPEC-150 §21, SPEC-170 TST-PAY-001..002, TST-CON-001..003). It builds the whole stack from an HTTP
// request to the database: createApp with the production service over the REAL repositories (the purchase repository of PR-L1-2c,
// the Checkout Attempt repository of PR-L1-3b, the NOOP record of API-CHK-001, the owner Order read) on the app_api_runtime role,
// the production Stripe creator and lookup over the Stripe simulator double (tests/harness/providers/stripe-double.ts), and one
// fake monotonic clock that the repository, the creator and the service all read. The Principal source is a stub that names a real
// Business Profile row (the real Neon Auth is not under test). Synthetic data only; nothing here is reachable from production code
// (production-no-tests). The Order, Attempt and Binding states are seeded and read back on the administrator connection by
// tests/harness/db/checkout-attempt-fixtures.ts.
//
// The NOOP record repository (`createCheckoutContinuationRepository`, PR-L1-3c C4-b) is loaded by a path that is a variable, so that
// this file type-checks before it exists; until C4 every case that builds the app fails with "cannot find module".
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { type Client, Pool } from "pg";
import type {
  PaymentCheckoutCreator,
  PaymentLookup,
} from "../../../packages/application/src/index.ts";
import {
  createCheckoutAttemptRepository,
  createEntryPurchaseRepository,
  createOwnerOrderReadRepository,
  createPurchaseEligibilityRepository,
} from "../../../packages/db/src/index.ts";
import { createCheckoutContinuationRepository } from "../../../packages/db/src/transactions/checkout-continuation.ts";
import {
  createStripeCheckoutCreator,
  createStripeLookup,
} from "../../../packages/providers/stripe/src/index.ts";
import {
  assembleCheckoutApp,
  type CheckoutServiceDeps,
  type Logger,
} from "../api/checkout-continuation-rig.ts";
import { principalFor } from "../api/purchase-start-rig.ts";
import { createFakeMonotonicClock, type FakeMonotonicClock } from "../clock/monotonic.ts";
import { SYNTHETIC_SECRET } from "../providers/stripe-checkout-support.ts";
import { createStripeDouble, type StripeDouble } from "../providers/stripe-double.ts";
import { createTestRateLimit } from "../rate-limit/api.ts";
import type { Seeded } from "./entry-purchase-fixtures.ts";

/** A Business Profile with the Auth Subject the stub Principal source reports. */
export type Who = Seeded & { readonly subject: string };

export async function ownerOf(admin: Client, profile: Seeded): Promise<Who> {
  const row = (
    await admin.query(
      "SELECT auth_subject::text AS subject FROM app.business_profiles WHERE id = $1::bigint",
      [profile.id],
    )
  ).rows[0] as { subject: string } | undefined;
  if (row === undefined) throw new Error("the Business Profile to sign in as was not found");
  return { ...profile, subject: row.subject };
}

/** The NOOP record repository of API-CHK-001. */
export async function createContinuationRepository(
  pool: Pool,
): Promise<CheckoutServiceDeps["noop"]> {
  return createCheckoutContinuationRepository(pool);
}

export type DbCheckoutHooks = {
  /** Runs before the real transaction B (bindCheckoutAndAwaitPayment), with the input the service sends it. */
  beforeBind?: (
    input: Parameters<CheckoutServiceDeps["attempts"]["bindCheckoutAndAwaitPayment"]>[0],
  ) => void | Promise<void>;
  /** Runs after the real transaction B has answered, before the service sees the answer (the clock may be moved here). */
  afterBind?: () => void | Promise<void>;
  /** Runs before the real recordCheckoutAttemptResult, with its input (after the Provider has answered, outside any transaction). */
  beforeRecord?: (
    input: Parameters<CheckoutServiceDeps["attempts"]["recordCheckoutAttemptResult"]>[0],
  ) => void | Promise<void>;
  /** Runs before the Session retrieve (GET) of the lookup reaches the double. The creator's fetch is not wrapped. */
  onRetrieve?: (sessionId: string) => void | Promise<void>;
  /** Runs when the Stripe creator is called, before it sends (look at the database at the moment the Provider is called). */
  onCreate?: () => void | Promise<void>;
};

export type DbCheckoutOptions = {
  readonly pool: Pool;
  readonly who: Who;
  readonly clock?: FakeMonotonicClock;
  readonly double?: StripeDouble;
  readonly hooks?: DbCheckoutHooks;
  /** The pool of transaction B only (bind); every other statement uses `pool`. For a lossy COMMIT acknowledgement of transaction B. */
  readonly bindPool?: Pool;
  readonly overrides?: Record<string, unknown>;
  readonly logger?: Logger;
};

/**
 * createApp over the real repositories, signed in as `who`. The creator's sleep advances the fake clock by the requested delay (no
 * real waiting), so a same-key re-send is deterministic. Returns the assembled app plus the double and the clock.
 */
export async function dbCheckoutApp(options: DbCheckoutOptions) {
  const { pool, who } = options;
  const clock = options.clock ?? createFakeMonotonicClock();
  // The Session's `created` is the real time: the repository judges the Payment Deadline (created + 30 minutes) against the
  // database's own clock, which is real, whatever the fake monotonic clock says (SPEC-110 §29 step 9).
  // Every double counts its Session IDs from 1 and a Session ID is one Order's only (DB-PAY-002), so each app gets its own prefix.
  const double =
    options.double ??
    createStripeDouble({
      nowSeconds: () => Math.floor(Date.now() / 1000),
      sessionIdPrefix: `cs_test_c3${randomBytes(4).toString("hex")}_`,
    });
  const hooks = options.hooks ?? {};
  const real = createCheckoutAttemptRepository(pool, { monotonicNow: clock.now });
  const binder = options.bindPool
    ? createCheckoutAttemptRepository(options.bindPool, { monotonicNow: clock.now })
    : real;
  const seen = { prepare: 0, record: 0, bind: 0 };
  const attempts: CheckoutServiceDeps["attempts"] = {
    prepareCheckoutAttempt: (input) => {
      seen.prepare += 1;
      return real.prepareCheckoutAttempt(input);
    },
    recordCheckoutAttemptResult: async (input) => {
      seen.record += 1;
      await hooks.beforeRecord?.(input);
      return real.recordCheckoutAttemptResult(input);
    },
    bindCheckoutAndAwaitPayment: async (input) => {
      seen.bind += 1;
      await hooks.beforeBind?.(input);
      const answer = await binder.bindCheckoutAndAwaitPayment(input);
      await hooks.afterBind?.();
      return answer;
    },
  };
  const stripeCreator = createStripeCheckoutCreator(
    SYNTHETIC_SECRET,
    "test",
    options.logger,
    double.asFetch(),
    {
      now: clock.now,
      sleep: async (ms: number) => {
        clock.advance(ms);
      },
      random: () => 0.5,
    },
  );
  const creator: PaymentCheckoutCreator = {
    createCheckoutSession: async (request, creatorOptions) => {
      await hooks.onCreate?.();
      return stripeCreator.createCheckoutSession(request, creatorOptions);
    },
  };
  const doubleFetch = double.asFetch();
  const lookupFetch: typeof doubleFetch = async (input, init) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const retrieve = /\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(target);
    if (retrieve && (init?.method ?? "GET") === "GET") await hooks.onRetrieve?.(retrieve[1] ?? "");
    return doubleFetch(input, init);
  };
  const lookup: PaymentLookup = createStripeLookup(SYNTHETIC_SECRET, options.logger, lookupFetch);
  const purchases = createEntryPurchaseRepository(pool);
  // These cases are about the database and the Provider, not the rate limit (the Redis suite and the API suite are). Ten
  // concurrent requests of one Principal would otherwise meet the `purchase_checkout` burst limit of 3 (SPEC-140 SEC-ABU), so the
  // store admits everything unless the case gives `overrides` for the limiter.
  const permissive = createTestRateLimit({
    store: {
      evaluate: async (_mode, rules) => ({
        allowed: true,
        rules: rules.map(() => ({ exceeded: false, retryAfterMs: 0 })),
      }),
      assertReady: async () => {},
      close: async () => {},
    },
  });
  const built = await assembleCheckoutApp({
    attempts,
    noop: await createContinuationRepository(pool),
    creator,
    lookup,
    entryPurchases: purchases,
    cartPurchases: purchases,
    eligibility: createPurchaseEligibilityRepository(pool),
    owner: createOwnerOrderReadRepository(pool),
    clock,
    subject: who.subject,
    profileRef: who.ref,
    principal: () => principalFor(who.subject, who.ref, who.id),
    ...(options.overrides ? { overrides: options.overrides } : { rateLimit: permissive.rateLimit }),
  });
  return { ...built, double, clock, seen, real };
}
export type DbCheckoutApp = Awaited<ReturnType<typeof dbCheckoutApp>>;

// ---- what the runtime role has open ------------------------------------------------------------------------------------

/**
 * The backends of the runtime role that are not idle: a backend inside a transaction ('idle in transaction', 'active') while the
 * Provider is being called would break REL-TMO-002 / DB-TXN-003 (no Provider call inside a transaction).
 */
export async function runtimeBackendsNotIdle(
  admin: Client,
): Promise<{ state: string; query: string }[]> {
  return (
    await admin.query(
      `SELECT state, left(query, 80) AS query
         FROM pg_stat_activity
        WHERE datname = current_database() AND usename = 'app_api_runtime' AND pid <> pg_backend_pid()
          AND state IS NOT NULL AND state <> 'idle'`,
    )
  ).rows as { state: string; query: string }[];
}

// ---- a fault of transaction B -------------------------------------------------------------------------------------------

export type BindingFault = {
  /** How many times the fault raised an error (kept across ROLLBACK). */
  raised(): Promise<number>;
  remove(): Promise<void>;
};
/**
 * The INSERT of a Payment Binding fails with SQLSTATE 57014 (query_canceled, a temporary database failure) after the Order lock and
 * the Attempt update of transaction B, so transaction B rolls back (SPEC-170 FP.DB.INSIDE_STATEMENT). The trigger is created by the
 * setup identity in the test database only; remove() drops it with its schema.
 */
export async function installBindingQueryCanceledFault(admin: Client): Promise<BindingFault> {
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      PERFORM nextval('${schema}.raised_seq');
      RAISE EXCEPTION 'synthetic binding fault' USING ERRCODE = '57014';
    END
    $fn$;
    CREATE TRIGGER fault BEFORE INSERT ON app.payment_bindings FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
          )
        ).rows[0].n,
      ),
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS fault ON app.payment_bindings; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * An UPDATE of an Attempt to FAILED fails with SQLSTATE 57014 (the recording of a definitive refusal cannot be written). Same
 * installation and removal as the Binding fault.
 */
export async function installAttemptUpdateCanceledFault(
  admin: Client,
  options: { readonly result?: "FAILED" | "UNKNOWN" } = {},
): Promise<BindingFault> {
  const result = options.result ?? "FAILED";
  const schema = `r39x_fault_${randomBytes(6).toString("hex")}`;
  await admin.query(`CREATE SCHEMA ${schema};
    CREATE SEQUENCE ${schema}.raised_seq;
    CREATE FUNCTION ${schema}.fault() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS $fn$
    BEGIN
      IF NEW.creation_result = '${result}' THEN
        PERFORM nextval('${schema}.raised_seq');
        RAISE EXCEPTION 'synthetic attempt fault' USING ERRCODE = '57014';
      END IF;
      RETURN NEW;
    END
    $fn$;
    CREATE TRIGGER fault BEFORE UPDATE ON app.checkout_attempts FOR EACH ROW EXECUTE FUNCTION ${schema}.fault()`);
  return {
    raised: async () =>
      Number(
        (
          await admin.query(
            `SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${schema}.raised_seq`,
          )
        ).rows[0].n,
      ),
    remove: async () => {
      await admin.query(
        `DROP TRIGGER IF EXISTS fault ON app.checkout_attempts; DROP SCHEMA ${schema} CASCADE`,
      );
    },
  };
}

/**
 * A pool whose every connection is refused (a loopback port that was just closed): transaction B fails before it takes a lock
 * (SPEC-110 section 29 branch 4). The caller ends it.
 */
export async function unreachablePool(): Promise<Pool> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port was assigned");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const pool = new Pool({
    host: "127.0.0.1",
    port: address.port,
    user: "app_api_runtime",
    database: "unreachable",
    max: 1,
  });
  pool.on("error", () => undefined);
  return pool;
}

/**
 * Moves the creation time of a Payment Binding back by `minutes` (an administrator write): the generated Payment Deadline moves with
 * it, so a later prepare judges the Active Checkout as past its deadline (SPEC-110 §29 step 3), as it would after that much time.
 */
export async function ageBinding(admin: Client, orderId: string, minutes: number): Promise<void> {
  const done = await admin.query(
    `UPDATE app.payment_bindings
        SET checkout_session_created_at = checkout_session_created_at - make_interval(mins => $2::int)
      WHERE order_id = $1::bigint`,
    [orderId, minutes],
  );
  if (done.rowCount === 0) throw new Error("no Payment Binding to age");
}

/** The ID of every Session the double created, for a case that must not show one. */
export const sessionIdsOf = (double: StripeDouble): string[] =>
  double.sessions.map((session) => session.id);
