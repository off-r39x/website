// SPEC-170 §17.1 / TST-PRV-001..002 / TST-FLT-001..003: a deterministic Stripe simulator. Test-only: nothing under
// packages/ or apps/ may import it (TST-GEN-006). Only the behaviour the suites need is modelled
// (Checkout Session creation with Idempotency-Key replay); Stripe's queues, fraud checks and so on are not.
// L1-4 (Webhook) and L1-7 (Refund) extend `handle()` with their own routes and fault points.
import type { IncomingMessage, ServerResponse } from "node:http";

export type FaultSpec =
  /** Hangs without recording the request (the request never "reached" Stripe). Honors abort. */
  | { readonly point: "timeout_before_send" }
  /** Records the request, then hangs and ignores the abort signal. */
  | { readonly point: "abort_ignored" }
  /** Records the request, creates no Session, then hangs (honors abort unless told otherwise). */
  | { readonly point: "stall_before_processing"; readonly honorAbort?: boolean }
  /** Creates and stores the Session, records it, then loses the response. */
  | { readonly point: "accepted_then_response_lost"; readonly mode: "hang" | "reset" }
  /** Records the request, creates no Session, then resets the connection. */
  | { readonly point: "connection_reset_before_processing" }
  | {
      readonly point: "status_5xx";
      readonly status?: 500 | 502 | 503;
      readonly message?: string;
      readonly headers?: HeaderMap;
    }
  | { readonly point: "status_408"; readonly message?: string }
  | { readonly point: "status_409_in_use"; readonly message?: string; readonly headers?: HeaderMap }
  | {
      readonly point: "rate_limited_429";
      readonly retryAfter?: string;
      readonly message?: string;
      /** Extra response headers, e.g. a synthetic `date` for an HTTP-date Retry-After. */
      readonly headers?: HeaderMap;
      /** asFetch only: the headers arrive at once, the body this many ms later. */
      readonly bodyDelayMs?: number;
    }
  | {
      readonly point: "definitive_4xx";
      readonly status: 400 | 401 | 402 | 403 | 404;
      readonly message?: string;
    }
  /** Answers with an explicit Stripe error body (`type`, optional `code`) at any status, creating no Session. */
  | {
      readonly point: "error_response";
      readonly status: number;
      readonly type: string;
      readonly code?: string;
      readonly message?: string;
    }
  /**
   * Sends `status` and `headers`, then never finishes the body (errors it when the request is aborted). With `cutOff`,
   * the connection drops mid-body instead (the body read fails at once with a network error).
   */
  | {
      readonly point: "stalled_body";
      readonly status: number;
      readonly headers?: HeaderMap;
      readonly cutOff?: boolean;
    }
  /**
   * Answers `status` with a raw body that is not a Stripe JSON error (empty, text, HTML, invalid JSON or JSON without
   * an `error` field), creating no Session.
   */
  | {
      readonly point: "unparseable_error";
      readonly status: number;
      readonly body: string;
      readonly headers?: HeaderMap;
    }
  /** The Session is created, but the 200 body is rewritten by `mutate` (it may delete or replace properties). */
  | {
      readonly point: "malformed_success";
      readonly mutate: (body: Record<string, unknown>) => Record<string, unknown>;
    }
  /** Waits `ms` (through `sleep`, default setTimeout) and then answers normally. */
  | {
      readonly point: "latency";
      readonly ms: number;
      readonly sleep?: (ms: number) => Promise<void>;
    };

export type FaultPoint = FaultSpec["point"];
type HeaderMap = Readonly<Record<string, string>>;

export interface DoubleRequest {
  readonly method: string;
  readonly path: string;
  /** Lower-cased header names. */
  readonly headers: HeaderMap;
  readonly body: string;
}
export type DoubleResponse =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly headers: HeaderMap;
      readonly body: string;
      readonly bodyDelayMs?: number;
    }
  | { readonly kind: "reset" }
  | { readonly kind: "hang"; readonly honorAbort: boolean }
  | {
      readonly kind: "stalled_body";
      readonly status: number;
      readonly headers: HeaderMap;
      readonly cutOff: boolean;
    };

export interface RecordedRequest {
  readonly index: number;
  readonly atMs: number;
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | null;
  /** Decoded form fields, keyed by the flat bracket name (for example `line_items[0][quantity]`). */
  readonly form: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly stripeVersionPresent: boolean;
  /** The Authorization value itself is never stored. */
  readonly authorization: "test" | "live" | "other";
  readonly replayed: boolean;
}
export interface StoredSession {
  readonly id: string;
  readonly idempotencyKey: string;
}

interface ActiveFault {
  readonly spec: FaultSpec;
  remaining: number;
}

export interface StripeDoubleOptions {
  /** Epoch seconds used for `created`. */
  readonly nowSeconds?: () => number;
  /** Monotonic milliseconds recorded as `atMs` (default `Date.now`, which fake timers also control). */
  readonly clockMs?: () => number;
  /**
   * The Session ID is `${sessionIdPrefix}${n}` (default `cs_test_synthetic`). A suite that runs several doubles against one
   * database gives each its own prefix: a Session ID is one Order's only (DB-PAY-002), and every double counts from 1.
   */
  readonly sessionIdPrefix?: string;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

export function parseForm(body: string): Record<string, string> {
  const form: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(body)) form[key] = value;
  return form;
}
function normalizeForm(form: Readonly<Record<string, string>>): string {
  return JSON.stringify(Object.entries(form).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function createStripeDouble(options: StripeDoubleOptions = {}) {
  const nowSeconds = options.nowSeconds ?? (() => 1_700_000_000);
  const clockMs = options.clockMs ?? (() => Date.now());
  const sessionIdPrefix = options.sessionIdPrefix ?? "cs_test_synthetic";
  const recorded: RecordedRequest[] = [];
  const sessions: StoredSession[] = [];
  const store = new Map<string, { normalized: string; body: Record<string, unknown> }>();
  const faults: ActiveFault[] = [];
  // PR-L1-3c: Sessions by ID, and the read-only retrieves (GET /v1/checkout/sessions/{id}) the continuation makes. They are kept
  // apart from `recorded` (the creations), so a suite that counts creations is not affected by a retrieve.
  const byId = new Map<string, Record<string, unknown>>();
  const retrieved: { index: number; atMs: number; id: string; authorization: string }[] = [];
  // Faults of the retrieve only (a creation fault never touches a retrieve): the next retrieves answer these errors in order.
  // `stall`: the retrieve is recorded and then hangs until its request is aborted (PR #175 review 3: an in-flight lookup the item's signal ends).
  const retrieveFaults: ({ status: number; type: string } | { stall: true })[] = [];
  const firedCount = new Map<FaultPoint, number>();
  let sequence = 0;

  function errorResponse(
    status: number,
    type: string,
    message: string,
    headers: HeaderMap = {},
    code?: string,
  ): DoubleResponse {
    return {
      kind: "response",
      status,
      headers: { ...JSON_HEADERS, ...headers },
      body: JSON.stringify({ error: { type, ...(code === undefined ? {} : { code }), message } }),
    };
  }

  function createSession(form: Readonly<Record<string, string>>): Record<string, unknown> {
    sequence += 1;
    const id = `${sessionIdPrefix}${sequence}`;
    let total = 0;
    for (let i = 0; form[`line_items[${i}][quantity]`] !== undefined; i++) {
      total +=
        Number(form[`line_items[${i}][price_data][unit_amount]`]) *
        Number(form[`line_items[${i}][quantity]`]);
    }
    const metadata: Record<string, string> = {};
    for (const [name, value] of Object.entries(form)) {
      const match = /^metadata\[(.+)\]$/.exec(name);
      if (match?.[1]) metadata[match[1]] = value;
    }
    return {
      id,
      object: "checkout.session",
      url: `https://checkout.stripe.com/c/pay/${id}`,
      created: nowSeconds(),
      expires_at: Number(form.expires_at),
      currency: form["line_items[0][price_data][currency]"] ?? null,
      client_reference_id: form.client_reference_id ?? null,
      metadata,
      amount_total: total,
      livemode: false,
      status: "open",
      mode: "payment",
      payment_status: "unpaid",
    };
  }
  function remember(body: Record<string, unknown>): Record<string, unknown> {
    byId.set(String(body.id), body);
    return body;
  }

  function nextFault(): FaultSpec | undefined {
    const active = faults.find((fault) => fault.remaining > 0);
    if (!active) return undefined;
    active.remaining -= 1;
    firedCount.set(active.spec.point, (firedCount.get(active.spec.point) ?? 0) + 1);
    return active.spec;
  }

  function ok(body: Record<string, unknown>, replayed: boolean): DoubleResponse {
    return {
      kind: "response",
      status: 200,
      headers: { ...JSON_HEADERS, ...(replayed ? { "idempotent-replayed": "true" } : {}) },
      body: JSON.stringify(body),
    };
  }

  /** The transport-independent core. */
  async function handle(request: DoubleRequest): Promise<DoubleResponse> {
    // A read-only retrieve of one Session. It never takes a fault of the creation and writes nothing.
    const retrieve =
      request.method === "GET"
        ? /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(request.path)
        : null;
    if (retrieve) {
      const id = retrieve[1] ?? "";
      const authorization = request.headers.authorization ?? "";
      retrieved.push({
        index: retrieved.length,
        atMs: clockMs(),
        id,
        authorization: authorization.startsWith("Bearer sk_test_") ? "test" : "other",
      });
      const retrieveFault = retrieveFaults.shift();
      if (retrieveFault && "stall" in retrieveFault) return { kind: "hang", honorAbort: true };
      if (retrieveFault)
        return errorResponse(retrieveFault.status, retrieveFault.type, "Synthetic retrieve fault");
      const found = byId.get(id);
      return found
        ? ok(structuredClone(found), false)
        : errorResponse(404, "invalid_request_error", "Synthetic no such checkout session");
    }
    const fault = nextFault();
    if (fault?.point === "timeout_before_send") return { kind: "hang", honorAbort: true };

    const form = parseForm(request.body);
    const authorization = request.headers.authorization ?? "";
    const key = request.headers["idempotency-key"] ?? null;
    const record = (replayed: boolean): void => {
      recorded.push({
        index: recorded.length,
        atMs: clockMs(),
        method: request.method,
        path: request.path,
        idempotencyKey: key,
        form,
        rawBody: request.body,
        stripeVersionPresent: "stripe-version" in request.headers,
        authorization: authorization.startsWith("Bearer sk_test_")
          ? "test"
          : authorization.startsWith("Bearer sk_live_")
            ? "live"
            : "other",
        replayed,
      });
    };

    if (request.method !== "POST" || request.path !== "/v1/checkout/sessions") {
      record(false);
      return errorResponse(404, "invalid_request_error", "Synthetic unrecognized request URL");
    }

    if (fault) {
      switch (fault.point) {
        case "abort_ignored":
          record(false);
          return { kind: "hang", honorAbort: false };
        case "stall_before_processing":
          record(false);
          return { kind: "hang", honorAbort: fault.honorAbort ?? true };
        case "connection_reset_before_processing":
          record(false);
          return { kind: "reset" };
        case "status_5xx":
          record(false);
          return errorResponse(
            fault.status ?? 500,
            "api_error",
            fault.message ?? "Synthetic server error",
            fault.headers,
          );
        case "status_408":
          record(false);
          return errorResponse(408, "api_error", fault.message ?? "Synthetic request timeout");
        case "status_409_in_use":
          record(false);
          // Stripe marks a concurrent request on the same key with code idempotency_key_in_use.
          return errorResponse(
            409,
            "idempotency_error",
            fault.message ?? "Synthetic request in progress",
            fault.headers,
            "idempotency_key_in_use",
          );
        case "rate_limited_429":
          record(false);
          return {
            ...errorResponse(429, "rate_limit_error", fault.message ?? "Synthetic rate limit", {
              ...(fault.headers ?? {}),
              ...(fault.retryAfter === undefined ? {} : { "retry-after": fault.retryAfter }),
            }),
            ...(fault.bodyDelayMs === undefined ? {} : { bodyDelayMs: fault.bodyDelayMs }),
          };
        case "definitive_4xx": {
          record(false);
          // Stripe's documented v1 types: authentication failures (401/403) are invalid_request_error too.
          const type = fault.status === 402 ? "card_error" : "invalid_request_error";
          return errorResponse(fault.status, type, fault.message ?? "Synthetic client error");
        }
        case "error_response":
          record(false);
          return errorResponse(
            fault.status,
            fault.type,
            fault.message ?? "Synthetic error",
            {},
            fault.code,
          );
        case "stalled_body":
          record(false);
          return {
            kind: "stalled_body",
            status: fault.status,
            headers: { ...JSON_HEADERS, ...(fault.headers ?? {}) },
            cutOff: fault.cutOff === true,
          };
        case "unparseable_error":
          record(false);
          return {
            kind: "response",
            status: fault.status,
            headers: { "content-type": "text/plain", ...(fault.headers ?? {}) },
            body: fault.body,
          };
        case "latency":
          await (fault.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(
            fault.ms,
          );
          break;
        default:
          break;
      }
    }

    // Natural behaviour: idempotent replay or a new Session.
    const normalized = normalizeForm(form);
    let response: DoubleResponse;
    let body: Record<string, unknown>;
    // Read the store only now, after any latency: a concurrent request may have created the Session meanwhile.
    const stored = key === null ? undefined : store.get(key);
    if (key !== null && stored) {
      record(true);
      if (stored.normalized !== normalized) {
        return errorResponse(400, "idempotency_error", "Synthetic idempotency error");
      }
      body = stored.body;
      response = ok(body, true);
    } else {
      record(false);
      body = remember(createSession(form));
      sessions.push({ id: String(body.id), idempotencyKey: key ?? "" });
      if (key !== null) store.set(key, { normalized, body: structuredClone(body) });
      response = ok(body, false);
    }

    if (fault?.point === "accepted_then_response_lost") {
      return fault.mode === "reset" ? { kind: "reset" } : { kind: "hang", honorAbort: true };
    }
    if (fault?.point === "malformed_success") {
      return ok(fault.mutate(structuredClone(body)), false);
    }
    return response;
  }

  function headerRecord(init: RequestInit | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      out[name.toLowerCase()] = value;
    });
    return out;
  }

  /** fetch-compatible transport for the SDK's Fetch HTTP client. */
  function asFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const outcome = await handle({
        method: init?.method ?? "GET",
        path: url.pathname,
        headers: headerRecord(init),
        // The adapter may hand fetch a stream body (no implicit 421 re-send); read it like a socket would.
        body:
          typeof init?.body === "string"
            ? init.body
            : init?.body
              ? await new Response(init.body).text()
              : "",
      });
      if (outcome.kind === "reset") throw new TypeError("fetch failed");
      if (outcome.kind === "hang") {
        const signal = init?.signal;
        return new Promise<Response>((_, reject) => {
          if (!outcome.honorAbort || !signal) return;
          const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (outcome.kind === "stalled_body") {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (outcome.cutOff) {
              controller.error(new TypeError("terminated"));
              return;
            }
            const abort = () =>
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          },
        });
        return new Response(body, { status: outcome.status, headers: outcome.headers });
      }
      if (outcome.kind === "response" && outcome.bodyDelayMs !== undefined) {
        const { bodyDelayMs, body: text } = outcome;
        const delayed = new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            }, bodyDelayMs);
          },
        });
        return new Response(delayed, { status: outcome.status, headers: outcome.headers });
      }
      return new Response(outcome.body, { status: outcome.status, headers: outcome.headers });
    }) as typeof fetch;
  }

  /** node:http handler. `reset` destroys the socket after the request body was fully read. */
  function asNodeHandler(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) {
          headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : (value ?? "");
        }
        void handle({
          method: req.method ?? "GET",
          path: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
          headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }).then((outcome) => {
          if (outcome.kind === "reset") req.socket.destroy();
          else if (outcome.kind === "response") {
            res.writeHead(outcome.status, outcome.headers);
            res.end(outcome.body);
          } else if (outcome.kind === "stalled_body") {
            res.writeHead(outcome.status, outcome.headers);
            res.flushHeaders();
          }
          // "hang": leave the request open until the client goes away.
        });
      });
    };
  }

  return {
    handle,
    asFetch,
    asNodeHandler,
    /** Arms a fault for the next `times` matching-order requests (TST-FLT-001: once, N times, or "always"). */
    inject(spec: FaultSpec, times: number | "always" = 1): void {
      faults.push({ spec, remaining: times === "always" ? Number.POSITIVE_INFINITY : times });
    },
    fired(point: FaultPoint): number {
      return firedCount.get(point) ?? 0;
    },
    /** Stores a Session for `key` created from `form` (a result for a different payload under the same key). */
    seed(key: string, form: Readonly<Record<string, string>>): void {
      const body = remember(createSession(form));
      sessions.push({ id: String(body.id), idempotencyKey: key });
      store.set(key, { normalized: normalizeForm(form), body: structuredClone(body) });
    },
    get requests(): readonly RecordedRequest[] {
      return recorded;
    },
    /** The read-only retrieves (GET) of a Session, in order. */
    get retrieves(): readonly { index: number; atMs: number; id: string; authorization: string }[] {
      return retrieved;
    },
    /** The next `times` retrieves answer this error (5xx: a temporary failure; 401 / 404: a definitive one). Creations are not affected. */
    injectRetrieveFault(status: number, times = 1): void {
      for (let i = 0; i < times; i++)
        retrieveFaults.push({
          status,
          type: status >= 500 ? "api_error" : "invalid_request_error",
        });
    },
    /** The next retrieve is recorded and then never answers: it ends only when its request is aborted (PR #175 review 3). */
    stallNextRetrieve(): void {
      retrieveFaults.push({ stall: true });
    },
    /** Changes the status a later retrieve of the Session shows (a Session that expired or was paid at Stripe); the url goes with `open`. */
    setSessionStatus(id: string, status: "open" | "complete" | "expired"): void {
      const found = byId.get(id);
      if (!found) throw new Error("the Session to change was not found");
      found.status = status;
      if (status !== "open") found.url = null;
      if (status === "complete") found.payment_status = "paid";
    },
    /**
     * PR-L1-3d (REL-PAY-014): changes the payment_status a later retrieve shows. `expired` + `unpaid` is the only pair that ends a Checkout
     * for good (PAY-CHK-007); `expired` + `paid` is a Session the reconciliation must not treat as non-created. `complete` implies `paid`
     * (setSessionStatus), so only a non-complete Session can be told `unpaid` again here.
     */
    setSessionPaymentStatus(id: string, paymentStatus: "paid" | "unpaid"): void {
      const found = byId.get(id);
      if (!found) throw new Error("the Session to change was not found");
      found.payment_status = paymentStatus;
    },
    /**
     * PR-L1-3d (REL-PAY-015 item 1): overwrites fields of the stored Session, so that a later retrieve shows another amount_total,
     * currency, expires_at or created than the answer of the creation did (a same-key replay still returns the original creation answer, as the real Stripe does). Use `mutatedSuccess` for the answer of the creation alone.
     */
    setSessionFields(
      id: string,
      patch: Readonly<{
        amount_total?: number;
        currency?: string;
        expires_at?: number;
        created?: number;
      }>,
    ): void {
      const found = byId.get(id);
      if (!found) throw new Error("the Session to change was not found");
      Object.assign(found, patch);
    },
    /** The Session ID the next creation will have (a fixture can bind it to another Order beforehand). */
    peekNextSessionId(): string {
      return `${sessionIdPrefix}${sequence + 1}`;
    },
    /** The ID of the Session stored for an Idempotency-Key, or undefined (a creation that reached Stripe). */
    sessionIdForKey(key: string): string | undefined {
      const stored = store.get(key);
      return stored === undefined ? undefined : String(stored.body.id);
    },
    /** Changes the url a later retrieve of an open Session shows (a malformed answer of the read-only lookup). */
    setSessionUrl(id: string, url: string | null): void {
      const found = byId.get(id);
      if (!found) throw new Error("the Session to change was not found");
      found.url = url;
    },
    get sessions(): readonly StoredSession[] {
      return sessions;
    },
    get sessionsCreated(): number {
      return sessions.length;
    },
  };
}
export type StripeDouble = ReturnType<typeof createStripeDouble>;

/**
 * PR-L1-3d: a fault for `inject` whose creation answer carries other values (REL-PAY-015 item 1: the amount, the currency, the
 * `expires_at` the request sent, or `created`). Only the answer of this creation changes; the stored Session, and so the lookup, keep
 * the real values. (An existing `definitive_4xx` with status 400 already models the "400 for a key that was created", REL-PAY-014 /
 * section 21.2, so no new fault point is needed for it.)
 */
export const mutatedSuccess = (
  patch: Readonly<{
    amount_total?: number;
    currency?: string;
    expires_at?: number;
    created?: number;
  }>,
): FaultSpec => ({
  point: "malformed_success",
  mutate: (body) => ({ ...body, ...patch }),
});
