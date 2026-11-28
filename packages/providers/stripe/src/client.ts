import type { LogEvent } from "@off-r39x/observability";
import { TIMEOUTS } from "@off-r39x/reliability";
import Stripe from "stripe";

export function client(secret: string, transport?: typeof fetch): Stripe {
  return new Stripe(secret, {
    timeout: TIMEOUTS.stripeMs,
    maxNetworkRetries: 0,
    // Node socket inactivity timeouts reset on trickling bytes. Use the SDK
    // Fetch transport plus an adapter-owned monotonic total deadline.
    httpClient: Stripe.createFetchHttpClient(transport ?? fetch),
  });
}
export type Logger = { log(event: LogEvent): void };
