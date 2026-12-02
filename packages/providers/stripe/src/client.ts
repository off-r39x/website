import type { LogEvent } from "@off-r39x/observability";
import { TIMEOUTS } from "@off-r39x/reliability";
import Stripe from "stripe";

const codeOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/**
 * The SDK re-sends once on a top-level ECONNRESET/EPIPE code even with maxNetworkRetries 0.
 * Hide only those codes at the transport boundary so same-key retry stays in one layer (REL-RTY-006).
 */
function guarded(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    try {
      return await transport(input, init);
    } catch (cause) {
      const code = codeOf(cause);
      if (code === "ECONNRESET" || code === "EPIPE") throw new TypeError("fetch failed", { cause });
      throw cause;
    }
  };
}

export function client(secret: string, transport?: typeof fetch): Stripe {
  return new Stripe(secret, {
    timeout: TIMEOUTS.stripeMs,
    maxNetworkRetries: 0,
    // Node socket inactivity timeouts reset on trickling bytes. Use the SDK
    // Fetch transport plus an adapter-owned monotonic total deadline.
    httpClient: Stripe.createFetchHttpClient(guarded(transport ?? fetch)),
  });
}
export type Logger = { log(event: LogEvent): void };
