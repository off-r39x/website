// PR-L1-3b review F-4 (G1 unit, a compile-time check): the Checkout provider input that the db package hands back
// (CheckoutProviderRequestSnapshot, an internal type defined in packages/db next to the repository; it is not a Zod-derived
// wire type, so the duplicate definition is covered by this check; PAY-CHK-008: the same Order Snapshot is sent) stays
// compatible with the application port's CheckoutSessionRequest. Adding successUrl and cancelUrl (which
// the service takes from its configuration) must give a value the port accepts, and the two key sets must differ by exactly
// those two keys. A field added to only one side fails `pnpm typecheck` here. There is nothing to compute at run time.
import { describe, expectTypeOf, it } from "vitest";
import type {
  CheckoutLineItem,
  CheckoutSessionRequest,
} from "../../packages/application/src/index.ts";
import type { CheckoutProviderRequestSnapshot } from "../../packages/db/src/index.ts";

type ServiceAdded = "successUrl" | "cancelUrl";

describe("TC-PAY-CHK-008-002 the db provider-request snapshot plus the redirect URLs is a CheckoutSessionRequest (PAY-CHK-008)", () => {
  it("TC-PAY-CHK-008-002 the snapshot with successUrl and cancelUrl added is assignable to CheckoutSessionRequest", () => {
    const snapshot = null as unknown as CheckoutProviderRequestSnapshot;
    const request = {
      ...snapshot,
      successUrl: "https://example.test/ok",
      cancelUrl: "https://example.test/cancel",
    } satisfies CheckoutSessionRequest;
    expectTypeOf(request).toMatchTypeOf<CheckoutSessionRequest>();
  });

  it("TC-PAY-CHK-008-002 the key sets differ by exactly successUrl and cancelUrl, and a line item has the CheckoutLineItem shape", () => {
    expectTypeOf<keyof CheckoutProviderRequestSnapshot>().toEqualTypeOf<
      Exclude<keyof CheckoutSessionRequest, ServiceAdded>
    >();
    expectTypeOf<
      CheckoutProviderRequestSnapshot["lineItems"][number]
    >().toEqualTypeOf<CheckoutLineItem>();
  });
});
