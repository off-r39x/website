// PR-L1-4a rig of the Stripe Webhook intake (SPEC-070 section 17.1, SPEC-110 section 32, plan 20261212-l1-4a). The route is
// not registered in the production route table (that is PR-L1-4c), so the cases mount the intake on a throwaway Hono app
// with the production request-context middleware only. The verifier is the real one (raw bytes, real signatures), wrapped
// by a counter; the Receipt repository is either a fake with a recorded input (api / security cases) or the real one on
// real PostgreSQL 17 (db cases). The dispatch is a spy that answers 202, so a response that came from the intake itself
// (200, 400, 413, 500, 503) can never be mistaken for one that came from the dispatch; it can be held open (holdDispatch)
// so that parallel deliveries overlap while the first one is still being handled (TC-PAY-IDM-003-001). Test only;
// synthetic data only.
import type { PaymentWebhookVerifier } from "@off-r39x/application";
import { Hono } from "hono";
import type { ApiEnvironment } from "../../../apps/api/src/api/failure.ts";
import { requestContextMiddleware } from "../../../apps/api/src/api/middleware/request-context.ts";
import {
  createStripeWebhookIntake,
  type StripeWebhookDelivery,
  type StripeWebhookIntakeDependencies,
} from "../../../apps/api/src/api/webhooks/stripe.ts";
import type {
  ResolveWebhookReceiptInput,
  TransactionResult,
  WebhookReceiptProcessingState,
  WebhookReceiptResolution,
  WebhookReceiptTakeover,
} from "../../../packages/db/src/index.ts";
import { createStripeWebhookVerifier } from "../../../packages/providers/stripe/src/index.ts";
import {
  createStripeLogRig,
  SYNTHETIC_API_KEY,
  SYNTHETIC_EXECUTION_ID,
  SYNTHETIC_REQUEST_ID,
} from "../providers/stripe-log-rig.ts";
import { WEBHOOK_SECRET_CURRENT } from "../providers/stripe-webhook-events.ts";

export const WEBHOOK_PATH = "/webhook";
export { SYNTHETIC_REQUEST_ID };

type Receipts = StripeWebhookIntakeDependencies["receipts"];

export type FakeFailure =
  | { readonly kind: "throw"; readonly error: unknown }
  | { readonly kind: "commit_unknown" };

/**
 * A synthetic `updated_at` token in the repository's format (UTC, microsecond precision): the n-th write of the fake.
 * The values are not times the cases rely on; they only have to differ from one write to the next.
 */
export const syntheticReceiptVersion = (n: number): string =>
  `2030-01-01T00:00:00.${String(n).padStart(6, "0")}Z`;

/**
 * A Receipt repository that remembers Event IDs the way the unique index does, and records every input. The takeover
 * (SPEC-110 section 32 step 9) succeeds only for a RECEIVED Receipt the case marked as stale, and only once: it writes a
 * new version, so the Receipt is no longer stale.
 */
export interface FakeReceipts {
  readonly repository: Receipts;
  readonly inputs: ResolveWebhookReceiptInput[];
  /** The Event IDs the takeover was asked for, in order. */
  readonly takeOverCalls: string[];
  /** The state per Event ID: set it to simulate a Receipt that already exists. */
  readonly states: Map<string, WebhookReceiptProcessingState>;
  /** The `updated_at` token per Event ID (set by every write of the fake, and for each initial Receipt). */
  readonly versions: Map<string, string>;
  /** RECEIVED Receipts whose last update is more than 8 seconds old: the takeover of one of them succeeds once. */
  readonly stale: Set<string>;
  failWith(failure: FakeFailure | undefined): void;
  failTakeOverWith(failure: FakeFailure | undefined): void;
}

export function createFakeReceipts(
  initial: Readonly<Record<string, WebhookReceiptProcessingState>> = {},
): FakeReceipts {
  const inputs: ResolveWebhookReceiptInput[] = [];
  const takeOverCalls: string[] = [];
  const states = new Map<string, WebhookReceiptProcessingState>(Object.entries(initial));
  let writes = 0;
  const nextVersion = () => syntheticReceiptVersion(++writes);
  const versions = new Map<string, string>(
    Object.keys(initial).map((id) => [id, nextVersion()] as const),
  );
  const stale = new Set<string>();
  let failure: FakeFailure | undefined;
  let takeOverFailure: FakeFailure | undefined;
  const repository: Receipts = {
    async resolve(
      input: ResolveWebhookReceiptInput,
    ): Promise<TransactionResult<WebhookReceiptResolution>> {
      inputs.push(input);
      if (failure?.kind === "throw") throw failure.error;
      if (failure?.kind === "commit_unknown") return { status: "commit_unknown" };
      const existing = states.get(input.stripeEventId);
      if (existing) {
        let updatedAt = versions.get(input.stripeEventId);
        if (updatedAt === undefined) {
          updatedAt = nextVersion();
          versions.set(input.stripeEventId, updatedAt);
        }
        return {
          status: "committed",
          value: { kind: "existing", processingState: existing, updatedAt },
        };
      }
      const updatedAt = nextVersion();
      states.set(input.stripeEventId, "RECEIVED");
      versions.set(input.stripeEventId, updatedAt);
      return { status: "committed", value: { kind: "created", updatedAt } };
    },
    async takeOver(stripeEventId: string): Promise<TransactionResult<WebhookReceiptTakeover>> {
      takeOverCalls.push(stripeEventId);
      if (takeOverFailure?.kind === "throw") throw takeOverFailure.error;
      if (takeOverFailure?.kind === "commit_unknown") return { status: "commit_unknown" };
      if (states.get(stripeEventId) !== "RECEIVED" || !stale.has(stripeEventId))
        return { status: "committed", value: { kind: "not_taken_over" } };
      stale.delete(stripeEventId);
      const updatedAt = nextVersion();
      versions.set(stripeEventId, updatedAt);
      return { status: "committed", value: { kind: "taken_over", updatedAt } };
    },
  };
  return {
    repository,
    inputs,
    takeOverCalls,
    states,
    versions,
    stale,
    failWith: (next) => {
      failure = next;
    },
    failTakeOverWith: (next) => {
      takeOverFailure = next;
    },
  };
}

export interface IntakeRigOptions {
  readonly secrets?: { readonly current: string; readonly previous?: string };
  readonly mode?: "live" | "test";
  readonly receipts?: Receipts;
  /** Stage 2 of the rate limit (SPEC-110 section 24.1), after the signature and before the database. */
  readonly afterVerification?: StripeWebhookIntakeDependencies["afterVerification"];
  /** When given, the dispatch is recorded at once but answers only after this settles (the request stays open). */
  readonly holdDispatch?: Promise<void>;
}

export interface IntakeRig {
  readonly app: Hono<ApiEnvironment>;
  /**
   * The order of the intake's calls: "verify" (the signature, SPEC-110 section 32 steps 3-4), "after" (stage 2),
   * "read_event" (the checks of step 5), "resolve", "take_over", "dispatch".
   */
  readonly order: string[];
  readonly verifyCalls: () => number;
  readonly afterCalls: () => number;
  readonly dispatched: StripeWebhookDelivery[];
  readonly lines: string[];
  readonly records: Record<string, unknown>[];
  of(eventName: string): Record<string, unknown>[];
  post(
    body: string | Uint8Array | ReadableStream<Uint8Array> | undefined,
    headers?: Record<string, string>,
  ): Promise<Response>;
}

/** The intake behind a POST on a throwaway app, with the Operation API-WHK-001 set the way the route registry will. */
export function createIntakeRig(options: IntakeRigOptions = {}): IntakeRig {
  const logs = createStripeLogRig();
  const order: string[] = [];
  const dispatched: StripeWebhookDelivery[] = [];
  let verifyCalls = 0;
  let afterCalls = 0;
  const real = createStripeWebhookVerifier(
    SYNTHETIC_API_KEY,
    options.secrets ?? { current: WEBHOOK_SECRET_CURRENT },
    options.mode ?? "test",
    logs.logger,
  );
  const verifier: PaymentWebhookVerifier = {
    verify(rawBody, signature) {
      verifyCalls++;
      order.push("verify");
      return real.verify(rawBody, signature);
    },
    verifySignature(rawBody, signature) {
      verifyCalls++;
      order.push("verify");
      const signed = real.verifySignature(rawBody, signature);
      if (signed === null) return null;
      return {
        secretSlot: signed.secretSlot,
        readEvent: () => {
          order.push("read_event");
          return signed.readEvent();
        },
      };
    },
  };
  const fallback = createFakeReceipts();
  const base = options.receipts ?? fallback.repository;
  const receipts: Receipts = {
    resolve: (input) => {
      order.push("resolve");
      return base.resolve(input);
    },
    takeOver: (stripeEventId) => {
      order.push("take_over");
      return base.takeOver(stripeEventId);
    },
  };
  const afterVerification = options.afterVerification;
  const holdDispatch = options.holdDispatch;
  const intake = createStripeWebhookIntake({
    verifier,
    receipts,
    dispatch: async (c, delivery) => {
      order.push("dispatch");
      dispatched.push(delivery);
      if (holdDispatch) await holdDispatch;
      return c.json({ dispatched: true }, 202);
    },
    ...(afterVerification
      ? {
          afterVerification: async (c) => {
            afterCalls++;
            order.push("after");
            return afterVerification(c);
          },
        }
      : {}),
  });
  const app = new Hono<ApiEnvironment>();
  app.use("*", requestContextMiddleware({ logger: logs.logger }));
  app.use("*", async (c, next) => {
    c.set("operationId", "API-WHK-001");
    c.set("operationExecutionId", SYNTHETIC_EXECUTION_ID);
    await next();
  });
  app.post(WEBHOOK_PATH, intake);
  return {
    app,
    order,
    verifyCalls: () => verifyCalls,
    afterCalls: () => afterCalls,
    dispatched,
    lines: logs.lines,
    records: logs.records,
    of: logs.of,
    post: async (body, headers = {}) =>
      await app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: { "X-Request-Id": SYNTHETIC_REQUEST_ID, ...headers },
        ...(body === undefined ? {} : { body, duplex: "half" }),
      } as RequestInit),
  };
}

/** The error envelope fields of a response, with the status. */
export async function errorOf(response: Response) {
  const text = await response.text();
  const json = JSON.parse(text) as { error: Record<string, unknown> };
  return { status: response.status, error: json.error, text };
}
