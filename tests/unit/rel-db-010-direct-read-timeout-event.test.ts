// PR #125 review finding 1 / REL-DB-010, OBS-DB-002, SPEC-160 section 22-23, Acceptance 42.
// A statement timeout (SQLSTATE 57014) on a single read that goes straight to the pool is answered `unavailable` and
// is also observable: exactly one `reliability.timeout.occurred` goes to the logger registered with observeDatabase(),
// in the same shape as a 57014 before COMMIT inside transaction() (level ERROR, result FAILED, failure_class
// TEMPORARY_FAILURE, attempt 1, is_retry false, sqlstate, bounded query_name, duration_ms). The raw error message and the
// SQL text are never logged. Other failures (08006, an errno without SQLSTATE, 23514, 42P01) emit no timeout event.
// No PostgreSQL: the pool rejects with a synthetic error (TST-DB-001: this is NOT evidence of a real statement timeout;
// that is TC-REL-DB-010-007). Written before the fix: until the three repositories log the event, these cases fail on
// the missing event.
import type { LogEvent } from "@off-r39x/observability";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  createCurrentProfileRepository,
  createPrincipalRepository,
  createPublicContentRepository,
  createPurchaseEligibilityRepository,
} from "../../packages/db/src/index.ts";
import { observeDatabase } from "../../packages/db/src/observability.ts";

const SUBJECT = "00000000-0000-4000-8000-0000000000a1";
const REF = "00000000-0000-4000-8000-0000000000b1";
const RAW_MESSAGE = "synthetic-private-message canceling statement due to statement timeout";
const BOUNDED_NAME = /^[a-z_]+\.[a-z_]+$/;

const failing = (code: string | undefined) =>
  Object.assign(new Error(RAW_MESSAGE), code === undefined ? {} : { code });

function observedPool(failure: Error) {
  const events: LogEvent[] = [];
  const pool = {
    query: async () => {
      throw failure;
    },
    connect: async () => {
      throw failure;
    },
  } as unknown as Pool;
  observeDatabase(pool, { log: (event) => events.push(event) });
  return {
    pool,
    events,
    timeouts: () => events.filter((e) => e.event_name === "reliability.timeout.occurred"),
  };
}
const queryNameOf = (event: unknown): string => (event as { query_name: string }).query_name;

type Rig = { name: string; queryName: RegExp | string; call: (pool: Pool) => Promise<unknown> };
const PROFILE: Rig[] = [
  {
    name: "readCurrentBusinessProfile",
    queryName: "profiles.find_current",
    call: (pool) => createCurrentProfileRepository(pool).readCurrentBusinessProfile(SUBJECT),
  },
];
const ELIGIBILITY: Rig[] = [
  {
    name: "readPurchaseTargets",
    queryName: "purchase_eligibility.read_targets",
    call: (pool) =>
      createPurchaseEligibilityRepository(pool).readPurchaseTargets({
        authSubject: SUBJECT,
        entryRefs: [REF],
        goodsRefs: [],
        karaokeRefs: [],
      }),
  },
];
type PublicRepo = ReturnType<typeof createPublicContentRepository>;
const publicRig = (name: string, call: (repo: PublicRepo) => Promise<unknown>): Rig => ({
  name,
  queryName: /^public_content\.[a-z_]+$/,
  call: (pool) => call(createPublicContentRepository(pool)),
});
const PUBLIC: Rig[] = [
  publicRig("readPublicEvent", (r) => r.readPublicEvent()),
  publicRig("listPublishedFaqs", (r) => r.listPublishedFaqs()),
  publicRig("listPublishedAnnouncements", (r) => r.listPublishedAnnouncements()),
  publicRig("readPublishedAnnouncement", (r) => r.readPublishedAnnouncement(REF)),
  publicRig("listEntryOfferings", (r) => r.listEntryOfferings()),
  publicRig("listGoods", (r) => r.listGoods()),
  publicRig("readGoods", (r) => r.readGoods(REF)),
  publicRig("listPublishedSponsorLogos", (r) => r.listPublishedSponsorLogos()),
];
const ALL: [string, Rig][] = [...PROFILE, ...ELIGIBILITY, ...PUBLIC].map((r) => [r.name, r]);

describe("TC-REL-DB-010-006 a 57014 on a single read sent to the pool is unavailable and one reliability.timeout.occurred (REL-DB-010, OBS-DB-002, SPEC-160 section 22-23)", () => {
  it.each(ALL)(
    "TC-REL-DB-010-006 %s: 57014 is { status: unavailable } with exactly one timeout event of the transaction() shape, and no raw message or SQL text",
    async (_name, rig) => {
      const fake = observedPool(failing("57014"));
      expect(await rig.call(fake.pool)).toEqual({ status: "unavailable" });
      expect(fake.timeouts()).toEqual([
        expect.objectContaining({
          event_name: "reliability.timeout.occurred",
          level: "ERROR",
          result: "FAILED",
          failure_class: "TEMPORARY_FAILURE",
          is_retry: false,
          attempt_number: 1,
          sqlstate: "57014",
          query_name: expect.stringMatching(BOUNDED_NAME),
          duration_ms: expect.any(Number),
        }),
      ]);
      const event = fake.timeouts()[0] as LogEvent & { duration_ms: number };
      expect(queryNameOf(event)).toMatch(rig.queryName);
      expect(event.duration_ms).toBeGreaterThanOrEqual(0);
      // Nothing else reports it as another failure, and no log line carries the error message or SQL text.
      expect(fake.events).toHaveLength(1);
      const logged = JSON.stringify(fake.events);
      expect(logged).not.toContain("synthetic-private-message");
      expect(logged).not.toContain("canceling statement");
      expect(logged).not.toMatch(/\b(select|from|where|with)\b\s/i);
      expect(logged).not.toMatch(/\bapp\./);
    },
  );

  it("TC-REL-DB-010-006 the reads of public-content have distinct stable query names (bounded, source-controlled), not derived from SQL text", async () => {
    const names: string[] = [];
    for (const rig of PUBLIC) {
      const fake = observedPool(failing("57014"));
      await rig.call(fake.pool);
      names.push(queryNameOf(fake.timeouts()[0]));
    }
    expect(new Set(names).size).toBe(PUBLIC.length);
    for (const name of names) expect(name).toMatch(/^public_content\.[a-z_]+$/);
    // Stable: the same read names itself the same on a second call.
    const again = observedPool(failing("57014"));
    await PUBLIC[1]?.call(again.pool);
    expect(queryNameOf(again.timeouts()[0])).toBe(names[1]);
  });

  it.each(["08006", "53300", "57P01"])(
    "TC-REL-DB-010-006 %s (unavailable, but not a statement timeout) is still unavailable and emits no timeout event",
    async (code) => {
      for (const [name, rig] of ALL) {
        const fake = observedPool(failing(code));
        expect(await rig.call(fake.pool), name).toEqual({ status: "unavailable" });
        expect(fake.timeouts(), name).toHaveLength(0);
      }
    },
  );

  it("TC-REL-DB-010-006 an errno without SQLSTATE (EAI_AGAIN) is unavailable and emits no timeout event", async () => {
    for (const [name, rig] of ALL) {
      const fake = observedPool(failing("EAI_AGAIN"));
      expect(await rig.call(fake.pool), name).toEqual({ status: "unavailable" });
      expect(fake.timeouts(), name).toHaveLength(0);
    }
  });

  it.each(["23514", "42P01"])(
    "TC-REL-DB-010-006 %s (a defect, a constraint) is rethrown and emits no timeout event",
    async (code) => {
      for (const [name, rig] of ALL) {
        const fake = observedPool(failing(code));
        await expect(rig.call(fake.pool), name).rejects.toMatchObject({ code });
        expect(fake.timeouts(), name).toHaveLength(0);
      }
    },
  );

  it("TC-REL-DB-010-006 a pool without a registered logger answers unavailable for 57014 and does not throw", async () => {
    const pool = {
      query: async () => {
        throw failing("57014");
      },
    } as unknown as Pool;
    for (const [name, rig] of ALL)
      expect(await rig.call(pool), name).toEqual({ status: "unavailable" });
  });

  it("TC-REL-DB-010-006 a logger that throws does not change the answer", async () => {
    const pool = {
      query: async () => {
        throw failing("57014");
      },
    } as unknown as Pool;
    observeDatabase(pool, {
      log: () => {
        throw new Error("logger failure");
      },
    });
    for (const [name, rig] of ALL)
      expect(await rig.call(pool), name).toEqual({ status: "unavailable" });
  });
});

// The Principal read (packages/db/src/principals.ts) is the fourth single read on the pool. It does not answer
// `unavailable`: it rejects with the driver's error, which packages/auth turns into AuthFailure("database") (503). Only
// the timeout event is added; the rejection is unchanged. pg's own error is not wrapped by drizzle here.
describe("TC-REL-DB-010-006 a 57014 on the Principal read rejects as before and logs one reliability.timeout.occurred (REL-DB-010, OBS-DB-002, SPEC-160 section 22-23)", () => {
  const find = (pool: Pool) => createPrincipalRepository(pool).findByAuthSubject(SUBJECT);

  it("TC-REL-DB-010-006 findByAuthSubject: 57014 rejects with the same error and logs exactly one timeout event of the transaction() shape, without the message or SQL text", async () => {
    const failure = failing("57014");
    const fake = observedPool(failure);
    await expect(find(fake.pool)).rejects.toBe(failure);
    expect(fake.timeouts()).toEqual([
      expect.objectContaining({
        event_name: "reliability.timeout.occurred",
        level: "ERROR",
        result: "FAILED",
        failure_class: "TEMPORARY_FAILURE",
        is_retry: false,
        attempt_number: 1,
        sqlstate: "57014",
        query_name: "principals.find_by_auth_subject",
        duration_ms: expect.any(Number),
      }),
    ]);
    expect(fake.events).toHaveLength(1);
    const logged = JSON.stringify(fake.events);
    expect(logged).not.toContain("synthetic-private-message");
    expect(logged).not.toMatch(/\b(select|from|where|with)\b\s/i);
    expect(logged).not.toContain(SUBJECT);
  });

  it.each(["08006", "EAI_AGAIN", "23514", undefined])(
    "TC-REL-DB-010-006 findByAuthSubject: %s rejects with the same error and emits no timeout event",
    async (code) => {
      const failure = failing(code);
      const fake = observedPool(failure);
      await expect(find(fake.pool)).rejects.toBe(failure);
      expect(fake.timeouts()).toHaveLength(0);
    },
  );

  it("TC-REL-DB-010-006 findByAuthSubject: a logger that throws does not change the rejection", async () => {
    const failure = failing("57014");
    const pool = {
      query: async () => {
        throw failure;
      },
    } as unknown as Pool;
    observeDatabase(pool, {
      log: () => {
        throw new Error("logger failure");
      },
    });
    await expect(find(pool)).rejects.toBe(failure);
  });
});
