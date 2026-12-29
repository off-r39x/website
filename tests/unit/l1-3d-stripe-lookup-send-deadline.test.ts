// PR-L1-3d (PR #175 review 5): the Stripe lookup judges its deadline and the caller's signal again right before the request is handed to
// fetch, as the creation does (REL-REC-002, REL-PAY-005, SPEC-150 sections 9 and 21.2). A process or event loop that stalls between
// checkout() and the send cannot fire the timer, so the timer alone would let a read leave after the item's 15 seconds or the request
// start + 30 minutes. A read that is not sent is no Provider call, so OBS-PAY-010 has nothing to record. The stall is a monotonic clock
// (performance.now) moved while the SDK prepares the request; the timers are real and never fire. Synthetic data only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeLookup } from "../../packages/providers/stripe/src/index.ts";
import { createStripeLogRig, SYNTHETIC_API_KEY } from "../harness/providers/stripe-log-rig.ts";

const SESSION = "cs_synthetic";
const REFUND = "re_synthetic";
const NOT_SENT = { kind: "TEMPORARY_FAILURE" };

afterEach(() => {
  vi.restoreAllMocks();
});

function rig() {
  let clock = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
  const log = createStripeLogRig();
  const transport = vi.fn(async (url: string | URL | Request) =>
    String(url).includes("/refunds/")
      ? Response.json({ id: REFUND, status: "succeeded" })
      : Response.json({ id: SESSION, status: "complete", payment_status: "paid" }),
  );
  const lookup = createStripeLookup(SYNTHETIC_API_KEY, log.logger, transport as typeof fetch);
  return {
    log,
    transport,
    lookup,
    now,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

describe("TC-REL-REC-002-404 the lookup checks its deadline and the caller's signal right before it sends: a stall while the request is prepared sends nothing (REL-REC-002, REL-PAY-005, SPEC-150 sections 9 and 21.2, OBS-PAY-010, PR #175 review 5)", () => {
  it.each([
    { name: "exactly at deadlineAt", at: 1_000 },
    { name: "long after deadlineAt", at: 60_000 },
    { name: "less than 1 ms before deadlineAt (no whole ms is left)", at: 999.5 },
  ])(
    "TC-REL-REC-002-404 the clock is $name when the request is about to leave: a temporary failure, no transport call, no provider_call or timeout record",
    async ({ at }) => {
      const r = rig();
      const running = r.lookup.checkout(SESSION, { deadlineAt: 1_000 });
      expect(r.transport, "the request is still being prepared").not.toHaveBeenCalled();
      r.setClock(at);
      expect(await running).toEqual(NOT_SENT);
      expect(r.transport).not.toHaveBeenCalled();
      expect(r.log.records).toEqual([]);
    },
  );

  it("TC-REL-REC-002-404 1 ms before deadlineAt the lookup is still sent, once, and answers", async () => {
    const r = rig();
    const running = r.lookup.checkout(SESSION, { deadlineAt: 1_000 });
    r.setClock(999);
    expect(await running).toMatchObject({ kind: "FOUND", status: "complete" });
    expect(r.transport).toHaveBeenCalledTimes(1);
    expect(r.log.of("payment.checkout.provider_call")).toHaveLength(1);
  });

  it("TC-REL-REC-002-404 a stall right after the time left was read does not move the deadline: it stays the caller's absolute instant", async () => {
    const r = rig();
    // The first read (the entry check) sees the full second; every later one is at the deadline.
    r.now.mockImplementationOnce(() => 0);
    r.setClock(1_000);
    expect(await r.lookup.checkout(SESSION, { deadlineAt: 1_000 })).toEqual(NOT_SENT);
    expect(r.transport).not.toHaveBeenCalled();
    expect(r.log.records).toEqual([]);
  });

  it("TC-REL-REC-002-404 the signal aborts while the request is prepared (before or after the preparation began): nothing is sent or recorded", async () => {
    for (const turns of [0, 1]) {
      const r = rig();
      const controller = new AbortController();
      const running = r.lookup.checkout(SESSION, {
        deadlineAt: 1_000,
        signal: controller.signal,
      });
      for (let turn = 0; turn < turns; turn++) await Promise.resolve();
      expect(r.transport, "the request is still being prepared").not.toHaveBeenCalled();
      controller.abort();
      expect(await running).toEqual(NOT_SENT);
      // The SDK goes on by itself after the call has answered: let it reach the transport boundary.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(r.transport).not.toHaveBeenCalled();
      expect(r.log.records).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("TC-REL-REC-002-404 without a caller's deadline the 10 second request deadline is checked before the send too, for a Session and for a Refund", async () => {
    for (const read of ["checkout", "refund"] as const) {
      const r = rig();
      const running = r.lookup[read](read === "checkout" ? SESSION : REFUND);
      r.setClock(10_000);
      expect(await running).toEqual(NOT_SENT);
      expect(r.transport).not.toHaveBeenCalled();
      expect(r.log.records).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});
