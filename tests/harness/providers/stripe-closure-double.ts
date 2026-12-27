// SPEC-170 §17.1 (`checkout.expire`, `checkout.expire rejected`), TST-PRV-001..002, TST-FLT-001..003: a deterministic Stripe
// simulator of the two calls the Checkout Session closure makes (SPEC-150 REL-PAY-016): the read-only retrieve
// `GET /v1/checkout/sessions/{id}` and `POST /v1/checkout/sessions/{id}/expire` with its Idempotency-Key store. PR-L1-2e-4.
// It is a separate file from stripe-double.ts (creation and retrieve), which is not changed (plan D-4, O-2). Test only: nothing
// under packages/ or apps/ may import it (TST-GEN-006). Synthetic data only (a Session ID is a `cs_test_` string that does not
// exist; no Email address, no Secret is stored: the Authorization value is reduced to its kind).
//
// Natural behaviour: a retrieve shows the Session; an expire of an `open` Session makes it `expired` / `unpaid` (no url) and the
// answer is kept for its Idempotency-Key (the same key again is answered with the first answer and `idempotent-replayed: true`,
// whatever the Session became meanwhile); a second expire request on a key whose first request is still being processed is a
// 409 `idempotency_error` / `idempotency_key_in_use`; an expire of a Session that is not `open` under another key is a 400
// `invalid_request_error` (Stripe publishes no code for it). Per-call scripts (`queue`) replace the natural answer of the next
// call of a method, in order; a hook can be awaited before and after every call (a barrier, a database read, a state change).
import type { IncomingMessage, ServerResponse } from "node:http";

export type SessionStatus = "open" | "complete" | "expired";
export type SessionPaymentStatus = "paid" | "unpaid" | "no_payment_required";
export interface SessionState {
  /** `null` is a Session without a status (the lookup reads it as FOUND with status null). */
  status: SessionStatus | null;
  paymentStatus: SessionPaymentStatus;
  /** Default: the Checkout URL of an open Session, null otherwise. */
  url?: string | null | undefined;
}

type HeaderMap = Readonly<Record<string, string>>;
export type ClosureMethod = "GET" | "POST";

/** A scripted answer of one call. `natural` is the answer the double gives without a script (use it to skip a call). */
export type ClosureFault =
  | { readonly kind: "natural" }
  /** An explicit Stripe error body at any status (`type` / `code` optional: an error object without a type is a 4xx the adapter cannot read). No Session changes. */
  | {
      readonly kind: "stripe_error";
      readonly status: number;
      readonly type?: string;
      readonly code?: string;
      readonly message?: string;
      readonly headers?: HeaderMap;
    }
  /** A raw body that is not a Stripe error (empty, text, HTML, invalid JSON, a 3xx with `location`). No Session changes. */
  | {
      readonly kind: "raw";
      readonly status: number;
      readonly body: string;
      readonly headers?: HeaderMap;
    }
  /** 200 with a JSON scalar body (`true`). No Session changes. */
  | { readonly kind: "json_scalar" }
  /** Natural answer (a POST takes its effect), then the 200 body is rewritten by `mutate`. */
  | {
      readonly kind: "malformed_success";
      readonly mutate: (body: Record<string, unknown>) => Record<string, unknown>;
    }
  /** The request is recorded and hangs until the client aborts it. */
  | { readonly kind: "hang" }
  /** The fetch rejects with a `TypeError("fetch failed")`; with `code` its `cause.code` is that Node error code (ECONNREFUSED, ECONNRESET, ...). No Session changes. */
  | { readonly kind: "connection_error"; readonly code?: string }
  /** A POST takes its natural effect and is stored for its key, then the answer is lost (hang until abort, or reset). */
  | { readonly kind: "lost"; readonly mode: "hang" | "reset" }
  /** A GET shows this state instead of the stored one (the stored one is unchanged). */
  | { readonly kind: "state"; readonly state: SessionState }
  /** Status and headers arrive, the body never finishes (errors on abort); `cutOff` drops the connection mid-body. */
  | {
      readonly kind: "stalled_body";
      readonly status: number;
      readonly headers?: HeaderMap;
      readonly cutOff?: boolean;
    }
  /** Waits `ms` through `sleep` (default setTimeout) and then answers naturally. */
  | {
      readonly kind: "latency";
      readonly ms: number;
      readonly sleep?: (ms: number) => Promise<void>;
    };

export interface ClosureRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: HeaderMap;
  readonly body: string;
}
export type ClosureResponse =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly headers: HeaderMap;
      readonly body: string;
    }
  | { readonly kind: "reset" }
  | { readonly kind: "refused"; readonly code: string | undefined }
  | { readonly kind: "hang" }
  | {
      readonly kind: "stalled_body";
      readonly status: number;
      readonly headers: HeaderMap;
      readonly cutOff: boolean;
    };

export interface RecordedCall {
  readonly index: number;
  readonly method: string;
  readonly path: string;
  /** The session ID the path names ("" when the path is not a Session path). */
  readonly sessionId: string;
  readonly expire: boolean;
  readonly idempotencyKey: string | null;
  readonly rawBody: string;
  readonly contentType: string | null;
  /** The Authorization value itself is never stored. */
  readonly authorization: "test" | "live" | "other";
  readonly replayed: boolean;
  /** The answer was the 409 of a request whose key was still being processed. */
  readonly inUse: boolean;
}
export interface CallInfo {
  readonly index: number;
  readonly method: string;
  readonly sessionId: string;
  readonly expire: boolean;
  readonly idempotencyKey: string | null;
}
export type CallHook = (info: CallInfo) => void | Promise<void>;

export interface ClosureDoubleOptions {
  /** Monotonic milliseconds noted for each call (default Date.now, which fake timers control). */
  readonly clockMs?: () => number;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;
const CHECKOUT_URL = (id: string) => `https://checkout.stripe.com/c/pay/${id}`;
const SESSION_PATH = /^\/v1\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)(\/expire)?$/;

export function createStripeClosureDouble(options: ClosureDoubleOptions = {}) {
  const clockMs = options.clockMs ?? (() => Date.now());
  const sessions = new Map<string, SessionState>();
  const calls: (RecordedCall & { atMs: number })[] = [];
  const queued: Record<ClosureMethod, { fault: ClosureFault; remaining: number }[]> = {
    GET: [],
    POST: [],
  };
  const expireStore = new Map<string, { status: number; body: string }>();
  const inFlight = new Set<string>();
  let before: CallHook | undefined;
  let after: CallHook | undefined;

  const bodyOf = (id: string, state: SessionState): Record<string, unknown> => ({
    id,
    object: "checkout.session",
    url: state.url === undefined ? (state.status === "open" ? CHECKOUT_URL(id) : null) : state.url,
    status: state.status,
    payment_status: state.paymentStatus,
    mode: "payment",
    livemode: false,
    created: 1_700_000_000,
    expires_at: 1_700_003_000,
    amount_total: 0,
    currency: "jpy",
    metadata: {},
  });
  const ok = (body: unknown, extra: HeaderMap = {}): ClosureResponse => ({
    kind: "response",
    status: 200,
    headers: { ...JSON_HEADERS, ...extra },
    body: JSON.stringify(body),
  });
  const errorBody = (
    status: number,
    error: { type?: string; code?: string; message?: string },
    headers: HeaderMap = {},
  ): ClosureResponse => ({
    kind: "response",
    status,
    headers: { ...JSON_HEADERS, ...headers },
    body: JSON.stringify({
      error: {
        ...(error.type === undefined ? {} : { type: error.type }),
        ...(error.code === undefined ? {} : { code: error.code }),
        message: error.message ?? "Synthetic error",
      },
    }),
  });

  function nextFault(method: ClosureMethod): ClosureFault {
    const list = queued[method];
    const head = list[0];
    if (!head) return { kind: "natural" };
    head.remaining -= 1;
    if (head.remaining <= 0) list.shift();
    return head.fault;
  }

  function naturalGet(id: string): ClosureResponse {
    const state = sessions.get(id);
    return state
      ? ok(bodyOf(id, state))
      : errorBody(404, { type: "invalid_request_error", message: "Synthetic no such session" });
  }
  /** The effect and the stored answer of an expire request that is not a replay. */
  function naturalExpire(id: string, key: string | null): ClosureResponse {
    const state = sessions.get(id);
    let response: ClosureResponse;
    if (!state) {
      response = errorBody(404, {
        type: "invalid_request_error",
        message: "Synthetic no such session",
      });
    } else if (state.status !== "open") {
      response = errorBody(400, {
        type: "invalid_request_error",
        message: "Synthetic session is not open",
      });
    } else {
      state.status = "expired";
      state.paymentStatus = "unpaid";
      state.url = null;
      response = ok(bodyOf(id, state));
    }
    if (key !== null && response.kind === "response")
      expireStore.set(key, { status: response.status, body: response.body });
    return response;
  }

  async function process(
    method: ClosureMethod,
    id: string,
    key: string | null,
    fault: ClosureFault,
    replay: boolean,
  ): Promise<ClosureResponse> {
    switch (fault.kind) {
      case "stripe_error":
        return errorBody(fault.status, fault, fault.headers);
      case "raw":
        return {
          kind: "response",
          status: fault.status,
          headers: { "content-type": "text/plain", ...(fault.headers ?? {}) },
          body: fault.body,
        };
      case "json_scalar":
        return { kind: "response", status: 200, headers: JSON_HEADERS, body: "true" };
      case "hang":
        return { kind: "hang" };
      case "connection_error":
        return fault.code === undefined ? { kind: "reset" } : { kind: "refused", code: fault.code };
      case "stalled_body":
        return {
          kind: "stalled_body",
          status: fault.status,
          headers: { ...JSON_HEADERS, ...(fault.headers ?? {}) },
          cutOff: fault.cutOff === true,
        };
      case "state": {
        if (method !== "GET") throw new Error("a state script applies to a GET");
        return ok(bodyOf(id, fault.state));
      }
      case "latency":
        await (fault.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(
          fault.ms,
        );
        break;
      default:
        break;
    }
    // The natural answer (also the base of `lost`, `malformed_success` and the end of `latency`).
    let natural: ClosureResponse;
    if (method === "GET") natural = naturalGet(id);
    else if (replay && key !== null) {
      const stored = expireStore.get(key);
      natural = stored
        ? {
            kind: "response",
            status: stored.status,
            headers: { ...JSON_HEADERS, "idempotent-replayed": "true" },
            body: stored.body,
          }
        : naturalExpire(id, key);
    } else natural = naturalExpire(id, key);
    if (fault.kind === "lost") return fault.mode === "reset" ? { kind: "reset" } : { kind: "hang" };
    if (fault.kind === "malformed_success" && natural.kind === "response")
      return ok(fault.mutate(JSON.parse(natural.body) as Record<string, unknown>));
    return natural;
  }

  async function handle(request: ClosureRequest): Promise<ClosureResponse> {
    const match = SESSION_PATH.exec(request.path);
    const id = match?.[1] ?? "";
    const expire = match?.[2] !== undefined;
    const method: ClosureMethod = request.method === "POST" ? "POST" : "GET";
    const key = request.headers["idempotency-key"] ?? null;
    const authorization = request.headers.authorization ?? "";
    const index = calls.length;
    const replay = expire && request.method === "POST" && key !== null && expireStore.has(key);
    // A second request on a key whose first request is still being processed (checked on arrival, before any hook).
    const inUse = expire && request.method === "POST" && key !== null && inFlight.has(key);
    const entry: RecordedCall & { atMs: number } = {
      index,
      atMs: clockMs(),
      method: request.method,
      path: request.path,
      sessionId: id,
      expire,
      idempotencyKey: key,
      rawBody: request.body,
      contentType: request.headers["content-type"] ?? null,
      authorization: authorization.startsWith("Bearer sk_test_")
        ? "test"
        : authorization.startsWith("Bearer sk_live_")
          ? "live"
          : "other",
      replayed: replay,
      inUse,
    };
    calls.push(entry);
    const info: CallInfo = {
      index,
      method: request.method,
      sessionId: id,
      expire,
      idempotencyKey: key,
    };
    const owns = expire && request.method === "POST" && key !== null && !inUse;
    if (owns && key !== null) inFlight.add(key);
    try {
      await before?.(info);
      let response: ClosureResponse;
      if (!match || (request.method !== "GET" && !(request.method === "POST" && expire)))
        response = errorBody(404, {
          type: "invalid_request_error",
          message: "Synthetic unrecognized request URL",
        });
      else if (inUse)
        response = errorBody(409, {
          type: "idempotency_error",
          code: "idempotency_key_in_use",
          message: "Synthetic request in progress",
        });
      else response = await process(method, id, key, nextFault(method), replay);
      await after?.(info);
      return response;
    } finally {
      if (owns && key !== null) inFlight.delete(key);
    }
  }

  const headerRecord = (init: RequestInit | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      out[name.toLowerCase()] = value;
    });
    return out;
  };

  /** fetch-compatible transport for the SDK's Fetch HTTP client. */
  function asFetch(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const outcome = await handle({
        method: init?.method ?? "GET",
        path: url.pathname,
        headers: headerRecord(init),
        // The adapter hands fetch a stream body (no implicit 421 re-send); read it like a socket would.
        body:
          typeof init?.body === "string"
            ? init.body
            : init?.body
              ? await new Response(init.body).text()
              : "",
      });
      if (outcome.kind === "reset") throw new TypeError("fetch failed");
      if (outcome.kind === "refused")
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(`connect ${outcome.code ?? ""}`), { code: outcome.code }),
        });
      if (outcome.kind === "hang") {
        const signal = init?.signal;
        return new Promise<Response>((_, reject) => {
          if (!signal) return;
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
      return new Response(outcome.body, { status: outcome.status, headers: outcome.headers });
    }) as typeof fetch;
  }

  /** node:http handler (real sockets). `reset` and `refused` destroy the socket after the request body was read. */
  function asNodeHandler(): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers))
          headers[name.toLowerCase()] = Array.isArray(value) ? value.join(",") : (value ?? "");
        void handle({
          method: req.method ?? "GET",
          path: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
          headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }).then((outcome) => {
          if (outcome.kind === "reset" || outcome.kind === "refused") req.socket.destroy();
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
    /** Adds a Session (default: open and unpaid). */
    addSession(
      id: string,
      state: SessionState = { status: "open", paymentStatus: "unpaid" },
    ): void {
      sessions.set(id, { ...state });
    },
    /** Changes a Session (a Session that expired or was paid at Stripe meanwhile). */
    setSession(id: string, patch: Partial<SessionState>): void {
      const state = sessions.get(id);
      if (!state) throw new Error("the Session to change was not found");
      Object.assign(state, patch);
      if (patch.status !== undefined && patch.status !== "open" && patch.url === undefined)
        state.url = null;
    },
    sessionOf(id: string): Readonly<SessionState> | undefined {
      const state = sessions.get(id);
      return state ? { ...state } : undefined;
    },
    /** The next `times` calls of `method` answer `fault` (consumed in order; afterwards the natural answer). */
    queue(method: ClosureMethod, fault: ClosureFault, times = 1): void {
      queued[method].push({ fault, remaining: times });
    },
    /** Runs before every call is answered (after it is recorded, and after the key is marked in flight). */
    beforeCall(hook: CallHook | undefined): void {
      before = hook;
    },
    /** Runs after the answer is decided and before it is returned. */
    afterCall(hook: CallHook | undefined): void {
      after = hook;
    },
    get calls(): readonly (RecordedCall & { atMs: number })[] {
      return calls;
    },
    get gets(): readonly RecordedCall[] {
      return calls.filter((call) => call.method === "GET");
    },
    get expires(): readonly RecordedCall[] {
      return calls.filter((call) => call.method === "POST" && call.expire);
    },
  };
}
export type StripeClosureDouble = ReturnType<typeof createStripeClosureDouble>;
