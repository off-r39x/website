// PR-L1-4a rig of the Stripe Webhook intake (SPEC-070 section 17.1, SPEC-110 section 32, plan 20261212-l1-4a). The route is
// not registered in the production route table (that is PR-L1-4c), so the cases mount the intake on a throwaway Hono app
// with the production request-context middleware only. The verifier is the real one (raw bytes, real signatures), wrapped
// by a counter; the Receipt repository is either a fake with a recorded input (api / security cases) or the real one on
// real PostgreSQL 17 (db cases). The dispatch is a spy that answers 202, so a response that came from the intake itself
// (200, 400, 413, 500, 503) can never be mistaken for one that came from the dispatch. Test only; synthetic data only.
import type { PaymentWebhookVerifier, VerifiedWebhook } from "@off-r39x/application";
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

/** A Receipt repository that remembers Event IDs the way the unique index does, and records every input. */
export interface FakeReceipts {
  readonly repository: Receipts;
  readonly inputs: ResolveWebhookReceiptInput[];
  /** The state per Event ID: set it to simulate a Receipt that already exists. */
  readonly states: Map<string, WebhookReceiptProcessingState>;
  failWith(failure: FakeFailure | undefined): void;
}

export function createFakeReceipts(
  initial: Readonly<Record<string, WebhookReceiptProcessingState>> = {},
): FakeReceipts {
  const inputs: ResolveWebhookReceiptInput[] = [];
  const states = new Map<string, WebhookReceiptProcessingState>(Object.entries(initial));
  let failure: FakeFailure | undefined;
  const repository: Receipts = {
    async resolve(
      input: ResolveWebhookReceiptInput,
    ): Promise<TransactionResult<WebhookReceiptResolution>> {
      inputs.push(input);
      if (failure?.kind === "throw") throw failure.error;
      if (failure?.kind === "commit_unknown") return { status: "commit_unknown" };
      const existing = states.get(input.stripeEventId);
      if (existing)
        return { status: "committed", value: { kind: "existing", processingState: existing } };
      states.set(input.stripeEventId, "RECEIVED");
      return { status: "committed", value: { kind: "created" } };
    },
  };
  return {
    repository,
    inputs,
    states,
    failWith: (next) => {
      failure = next;
    },
  };
}

export interface IntakeRigOptions {
  readonly secrets?: { readonly current: string; readonly previous?: string };
  readonly mode?: "live" | "test";
  readonly receipts?: Receipts;
  /** Stage 2 of the rate limit (SPEC-110 section 24.1), after the signature and before the database. */
  readonly afterVerification?: StripeWebhookIntakeDependencies["afterVerification"];
}

export interface IntakeRig {
  readonly app: Hono<ApiEnvironment>;
  /** The order of the intake's calls: "verify", "after", "resolve", "dispatch". */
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
  };
  const fallback = createFakeReceipts();
  const base = options.receipts ?? fallback.repository;
  const receipts: Receipts = {
    resolve: (input) => {
      order.push("resolve");
      return base.resolve(input);
    },
  };
  const afterVerification = options.afterVerification;
  const intake = createStripeWebhookIntake({
    verifier,
    receipts,
    dispatch: async (c, delivery) => {
      order.push("dispatch");
      dispatched.push(delivery);
      return c.json({ dispatched: true }, 202);
    },
    ...(afterVerification
      ? {
          afterVerification: async (c, event: VerifiedWebhook) => {
            afterCalls++;
            order.push("after");
            return afterVerification(c, event);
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
