import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { capabilityAuthorities } from "../../packages/auth/src/index.ts";
import {
  createRecordingAuditWriteFailureMetrics,
  METRIC_FAILURE_MARKER,
} from "../harness/api/audit-write-failure-metrics.ts";
import {
  auditWriteFailures,
  capabilityDenials,
  type EntrySalesRig,
  type EntrySalesRigOptions,
  entrySalesRig,
  KEY,
  OFFERING_REF,
  PROFILE_REF,
  type RolePrincipalKind,
  rolePrincipal,
} from "../harness/api/entry-sales-rig.ts";

// PR-L2-6 C1 (TC-AR-ROLE-016-001, TC-AR-ROLE-017-001, TC-AR-ROLE-018-001, TC-OBS-AUD-012-001 and TC-API-ADM-ENT-SALES-003-008, G5):
// SPEC-060 AR-ROLE-005 / 016 / 017 / 018 (only an active Administrator holding entry_sales.manage manages Entry sales; no other
// Capability substitutes), SPEC-140 SEC-AZ-009 / SEC-API-012 / 013, SPEC-110 §24 / §48.1 and SPEC-160 §34 / §36.3 / §37 (OBS-AUD-012:
// the Capability denial of a signed-in Actor is audited with CAPABILITY_DENIED and no target) for API-ADM-ENT-SALES-001 (GET),
// 002 (GET .../{offering_ref}) and 003 (PATCH) on createApp with a recording Offering store (no database). Every refusal asserts that
// no store function that reads or writes an Offering was called (TST-GEN-002) and that Stage 3 was not consumed. Written before the
// routes exist: the paths are 404 until PR-L2-6 C4. Synthetic data only.

// The Capability judgement stand-in (TC-AR-ROLE-017-001 / 018-001): while `only` is set, hasCapability answers true for exactly those
// Capabilities, whatever the Principal's Roles are. The Capability table gives every administrative Capability to ADMINISTRATOR, so a
// Principal holding tickets.manage.read or recovery.exception.execute but not entry_sales.manage cannot be built from Roles alone.
const heldCapabilities = vi.hoisted(() => ({ only: null as readonly string[] | null }));
vi.mock("../../packages/auth/src/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/auth/src/index.ts")>();
  return {
    ...actual,
    hasCapability: (principal: Parameters<typeof actual.hasCapability>[0], capability: string) =>
      heldCapabilities.only === null
        ? actual.hasCapability(principal, capability as Parameters<typeof actual.hasCapability>[1])
        : heldCapabilities.only.includes(capability),
  };
});
afterEach(() => {
  heldCapabilities.only = null;
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rigFor = (kind: RolePrincipalKind, options: EntrySalesRigOptions = {}) =>
  entrySalesRig({ principal: () => rolePrincipal(kind), ...options });

const OPERATIONS: {
  operationId: "API-ADM-ENT-SALES-001" | "API-ADM-ENT-SALES-002" | "API-ADM-ENT-SALES-003";
  send: (r: EntrySalesRig, headers?: Record<string, string | undefined>) => Promise<Response>;
}[] = [
  {
    operationId: "API-ADM-ENT-SALES-001",
    send: (r, headers) =>
      headers === undefined
        ? r.listOfferings()
        : r.send("/api/v1/admin/entry-offerings", {
            headers: Object.fromEntries(
              Object.entries(headers).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
          }),
  },
  {
    operationId: "API-ADM-ENT-SALES-002",
    send: (r, headers) =>
      headers === undefined
        ? r.readOffering(OFFERING_REF)
        : r.send(`/api/v1/admin/entry-offerings/${OFFERING_REF}`, {
            headers: Object.fromEntries(
              Object.entries(headers).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
          }),
  },
  {
    operationId: "API-ADM-ENT-SALES-003",
    send: (r, headers) => r.updateOffering(OFFERING_REF, { sales_capacity: 50 }, KEY, headers),
  },
];

const errorBody = async (res: Response) =>
  (await res.json()) as {
    data?: unknown;
    error: { code: string; request_id: string; retryable: boolean; details: unknown };
  };
/** No store function was called, except that the denial audit may have been (it is the only thing a refusal may write). */
const storeUntouched = (r: EntrySalesRig) =>
  expect(r.sales.sequence.filter((call) => call !== "denial")).toEqual([]);

describe("TC-AR-ROLE-016-001 only an active Administrator with entry_sales.manage reaches API-ADM-ENT-SALES-001 / 002 / 003; every other signed-in caller is 403 AUTHORIZATION_DENIED before any Offering is read or written (AR-ROLE-005, AR-ROLE-016, SEC-AZ-009, TST-AUTH-002)", () => {
  for (const { operationId, send } of OPERATIONS) {
    it(`TC-AR-ROLE-016-001 (a) ${operationId}: a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED (details null, retryable false, no data, no Offering reference in the body); no store function that reads or writes is called, no Stage 3 counter is written, one CAPABILITY_DENIED event is logged`, async () => {
      for (const kind of ["staff_only", "no_role"] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        expect(res.status, kind).toBe(403);
        const text = await res.clone().text();
        const body = await errorBody(res);
        expect(body.error, kind).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
          retryable: false,
        });
        expect(body, kind).not.toHaveProperty("data");
        expect(text, kind).not.toContain(OFFERING_REF);
        storeUntouched(r);
        expect(r.stage3Keys(), kind).toEqual([]);
        expect(capabilityDenials(r.records), kind).toHaveLength(1);
      }
    });

    it(`TC-AR-ROLE-016-001 (b) ${operationId}: a Principal who holds both the Administrator and the Staff Role and a plain Administrator are allowed: no CAPABILITY_DENIED event, no denial audit, and the Operation reaches the store`, async () => {
      for (const kind of ["admin", "admin_and_staff"] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        expect(res.status, kind).toBeLessThan(300);
        expect(capabilityDenials(r.records), kind).toEqual([]);
        expect(r.sales.denialCalls, kind).toEqual([]);
        expect(r.sales.sequence.length, kind).toBeGreaterThan(0);
      }
    });

    it(`TC-AR-ROLE-016-001 (c) ${operationId}: a refusal before an Actor can be resolved writes no denial audit and reads nothing: no token (401), an Email that is not verified (403 EMAIL_VERIFICATION_REQUIRED) and a verified Principal with no Business Profile (403)`, async () => {
      const none = rigFor("admin");
      const unauthenticated = await send(none, { Authorization: undefined });
      expect(unauthenticated.status).toBe(401);
      expect((await errorBody(unauthenticated)).error.code).toBe("AUTHENTICATION_REQUIRED");
      expect(none.sales.sequence).toEqual([]);
      expect(none.principalReads()).toBe(0);
      const unverified = rigFor("admin_unverified");
      const email = await send(unverified);
      expect(email.status).toBe(403);
      expect((await errorBody(email)).error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
      expect(unverified.sales.sequence).toEqual([]);
      const noProfile = rigFor("admin_no_profile");
      const profile = await send(noProfile);
      expect(profile.status).toBe(403);
      expect(noProfile.sales.sequence).toEqual([]);
    });
  }

  it("TC-AR-ROLE-016-001 (d) what the request says does not decide who the Actor is: a header, a body field or a query naming a Role, a Capability or another Profile does not turn a Staff-only Principal into an Administrator (DEV-API-005, AR-ROLE-004, TST-API-002)", async () => {
    const r = rigFor("staff_only");
    const headers = {
      "X-Role": "ADMINISTRATOR",
      "X-Capabilities": "entry_sales.manage",
      "X-Profile-Ref": "00000000-0000-4000-8000-000000000999",
    };
    const res = await r.updateRaw(
      OFFERING_REF,
      JSON.stringify({
        sales_capacity: 50,
        role: "ADMINISTRATOR",
        capabilities: ["entry_sales.manage"],
      }),
      KEY,
      headers,
    );
    expect(res.status).toBe(403);
    expect((await errorBody(res)).error.code).toBe("AUTHORIZATION_DENIED");
    storeUntouched(r);
    expect(r.sales.denialCalls.map((call) => call.actorProfileRef)).toEqual([PROFILE_REF]);
  });

  it("TC-AR-ROLE-016-001 (e) the guard comes before the body and the path: a Staff-only Principal sending a malformed body, an unknown field, a text/plain Content-Type or a bad path gets 403, never 400 or 415", async () => {
    for (const [name, path, raw, headers] of [
      ["malformed", OFFERING_REF, "{x", {}],
      ["unknown field", OFFERING_REF, '{"held_quantity":0}', {}],
      ["text/plain", OFFERING_REF, "{}", { "Content-Type": "text/plain" }],
      ["bad path", "not-a-uuid", '{"sales_capacity":1}', {}],
    ] as const) {
      const r = rigFor("staff_only");
      const res = await r.updateRaw(path, raw, KEY, headers);
      expect(res.status, name).toBe(403);
      storeUntouched(r);
      expect(r.stage3Keys(), name).toEqual([]);
    }
  });
});

describe("TC-AR-ROLE-017-001 / TC-AR-ROLE-018-001 no other Capability is an authority for Entry sales (SPEC-060 AR-ROLE-017 / 018, SPEC-110 §48.1)", () => {
  const route = () =>
    readFileSync(new URL("../../apps/api/src/api/routes/admin-sales.ts", import.meta.url), "utf8");

  it("TC-AR-ROLE-017-001 the Capability table keeps entry_sales.manage as its own Capability of ADMINISTRATOR, different from tickets.manage.read and karaoke_sales.manage, and the route module names entry_sales.manage and no tickets.manage.read", () => {
    const table = capabilityAuthorities as Record<string, string>;
    expect(table["entry_sales.manage"]).toBe("ADMINISTRATOR");
    expect(Object.keys(table)).toEqual(
      expect.arrayContaining(["tickets.manage.read", "karaoke_sales.manage"]),
    );
    const source = route();
    expect(source).toContain("entry_sales.manage");
    expect(source).not.toContain("tickets.manage.read");
    expect(source).not.toContain("karaoke_sales.manage");
  });

  it("TC-AR-ROLE-018-001 the route module names no recovery Capability: recovery.exception.execute is not an authority for the Operations, and it is not read from the request", () => {
    const source = route();
    expect(source).toContain("entry_sales.manage");
    expect(source).not.toContain("recovery.exception.execute");
  });
});

describe("TC-AR-ROLE-017-001 / TC-AR-ROLE-018-001 a Principal that holds another Capability but not entry_sales.manage is refused (SPEC-060 AR-ROLE-017 / 018, SPEC-140 SEC-API-013, SPEC-110 §48.1)", () => {
  for (const [id, capability] of [
    ["TC-AR-ROLE-017-001", "tickets.manage.read"],
    ["TC-AR-ROLE-018-001", "recovery.exception.execute"],
  ] as const)
    for (const { operationId, send } of OPERATIONS)
      it(`${id} (dynamic) ${operationId}: a Principal whose only Capability is ${capability} (the Administrator Role does not matter) is 403 AUTHORIZATION_DENIED; no store function that reads or writes is called, no Stage 3 counter is written and one CAPABILITY_DENIED event is logged`, async () => {
        heldCapabilities.only = [capability];
        const r = rigFor("admin");
        const res = await send(r);
        expect(res.status).toBe(403);
        expect((await errorBody(res)).error).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
          retryable: false,
        });
        storeUntouched(r);
        expect(r.stage3Keys()).toEqual([]);
        expect(capabilityDenials(r.records)).toHaveLength(1);
      });

  it("TC-AR-ROLE-017-001 control: the same Principal with entry_sales.manage as its only Capability is allowed on all three Operations, so the refusals above come from the missing Capability", async () => {
    for (const { operationId, send } of OPERATIONS) {
      heldCapabilities.only = ["entry_sales.manage"];
      const r = rigFor("admin");
      const res = await send(r);
      expect(res.status, operationId).toBeLessThan(300);
      expect(capabilityDenials(r.records), operationId).toEqual([]);
      expect(r.sales.sequence.length, operationId).toBeGreaterThan(0);
    }
  });
});

describe("TC-OBS-AUD-012-001 the Capability denial of a signed-in Actor is written as one denial audit, and a denial that cannot be written does not change the 403 (SPEC-160 §34 / §36.3 / §37 UCR-160-008, OBS-AUD-012, TST-OBS-005)", () => {
  for (const { operationId, send } of OPERATIONS)
    it(`TC-OBS-AUD-012-001 (a) ${operationId}: the denial carries the Operation, the Actor's Business Profile, the actor type STAFF for a Staff-only Principal and AUTHENTICATED_USER for one with no Role, no effective role, reason CAPABILITY_DENIED, no target (the Offering is not looked up for the audit), no summary, and the request id of the response`, async () => {
      for (const [kind, actorType] of [
        ["staff_only", "STAFF"],
        ["no_role", "AUTHENTICATED_USER"],
      ] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        const body = await errorBody(res);
        expect(r.sales.denialCalls, `${operationId} ${kind}`).toEqual([
          {
            operationId,
            requestId: body.error.request_id,
            operationExecutionId: expect.stringMatching(UUID),
            actorType,
            actorProfileRef: PROFILE_REF,
            effectiveRole: null,
            reasonCode: "CAPABILITY_DENIED",
            targetRef: null,
            summary: null,
          },
        ]);
      }
    });

  const FAULTS = ["SALES.DENIAL_UNAVAILABLE", "SALES.DENIAL_THROWS", "FAILED_UNEXPECTED"] as const;
  for (const fault of FAULTS)
    it(`TC-OBS-AUD-012-001 (${fault}) a Capability denial at the guard of the list, the detail and PATCH keeps its 403 AUTHORIZATION_DENIED, tries the denial audit once and logs observability.audit.write_failed (ERROR) once; the store reads and writes nothing`, async () => {
      for (const kind of ["staff_only", "no_role"] as const)
        for (const { operationId, send } of OPERATIONS) {
          const r = rigFor(kind);
          if (fault === "FAILED_UNEXPECTED")
            r.sales.setDenial({ status: "failed", failure: "unexpected" });
          else r.sales.inject(fault);
          const res = await send(r);
          const label = `${kind} ${operationId}`;
          expect(res.status, label).toBe(403);
          expect((await errorBody(res)).error, label).toMatchObject({
            code: "AUTHORIZATION_DENIED",
            details: null,
          });
          expect(r.sales.denialCalls, label).toHaveLength(1);
          const failures = auditWriteFailures(r.records);
          expect(failures, label).toHaveLength(1);
          expect(failures[0], label).toMatchObject({
            event_name: "observability.audit.write_failed",
            level: "ERROR",
          });
          storeUntouched(r);
        }
    });
});

describe("TC-API-ADM-ENT-SALES-003-008 mass assignment: the Client's counters, identifiers and prices are not an authority (SEC-API-012, SEC-API-013, BR-SAL-008, SPEC-110 §48.1 Zod, §53)", () => {
  it("TC-API-ADM-ENT-SALES-003-008 a body with held_quantity, committed_quantity, event_id, an Internal ID, the reference or a unit_price object is 400 VALIDATION_FAILED (details null, no data, the value is not echoed) and the store is not called, with or without a valid field; the Stage 3 counter is not consumed", async () => {
    for (const extra of [
      { held_quantity: 0 },
      { committed_quantity: 0 },
      { held_quantity: 999, committed_quantity: 999 },
      { event_id: "1" },
      { id: "1" },
      { offering_ref: "00000000-0000-4000-8000-000000000999" },
      { unit_price: { amount: "1", currency: "JPY" } },
    ])
      for (const base of [{}, { sales_capacity: 50 }]) {
        const r = rigFor("admin");
        const res = await r.updateOffering(OFFERING_REF, { ...base, ...extra });
        const label = JSON.stringify({ ...base, ...extra });
        expect(res.status, label).toBe(400);
        const body = await errorBody(res);
        expect(body.error, label).toMatchObject({ code: "VALIDATION_FAILED", details: null });
        expect(body, label).not.toHaveProperty("data");
        expect(r.sales.sequence, label).toEqual([]);
        expect(r.stage3Keys(), label).toEqual([]);
      }
  });

  it("TC-API-ADM-ENT-SALES-003-008 the Principal's Profile, not the request, is the Actor handed to the store, and a client unit_amount is only ever a validated JSON integer: a string amount is 400 before the store", async () => {
    const r = rigFor("admin");
    const res = await r.updateOffering(OFFERING_REF, { unit_amount: "3000" }, KEY, {
      "X-Profile-Ref": "00000000-0000-4000-8000-000000000999",
    });
    expect(res.status).toBe(400);
    expect(r.sales.sequence).toEqual([]);
    const ok = await r.updateOffering(
      OFFERING_REF,
      { unit_amount: 3000 },
      "synthetic-key-0000000002",
      {
        "X-Profile-Ref": "00000000-0000-4000-8000-000000000999",
      },
    );
    expect(ok.status).toBe(200);
    expect(r.sales.updateCalls[0]?.actorProfileRef).toBe(PROFILE_REF);
  });
});

describe("TC-API-ADM-ENT-SALES-003-040 a Capability denial whose Audit Event cannot be written is counted once with the Operation that was refused, and the 403 and the one log are unchanged (SPEC-160 §36.3 / §42, OBS-AUD-012, TST-OBS-005)", () => {
  const FAULTS = [
    ["SALES.DENIAL_UNAVAILABLE", "temporary_failure"],
    ["FAILED_UNEXPECTED", "unexpected_error"],
    ["SALES.DENIAL_THROWS", "unexpected_error"],
  ] as const;

  for (const { operationId, send } of OPERATIONS) {
    it(`TC-API-ADM-ENT-SALES-003-040 ${operationId}: a Staff-only and a no-Role Principal stay 403 AUTHORIZATION_DENIED and the failed denial is counted once; a metric that throws changes nothing; no Offering is read or written`, async () => {
      for (const [fault, reason] of FAULTS)
        for (const kind of ["staff_only", "no_role"] as const)
          for (const throws of [false, true]) {
            const label = `${fault} ${kind} throws=${throws}`;
            const metric = createRecordingAuditWriteFailureMetrics({ throws });
            const r = rigFor(kind, { auditWriteFailures: metric });
            if (fault === "FAILED_UNEXPECTED")
              r.sales.setDenial({ status: "failed", failure: "unexpected" });
            else r.sales.inject(fault);
            const res = await send(r);
            expect(res.status, label).toBe(403);
            const text = await res.clone().text();
            expect((await errorBody(res)).error, label).toMatchObject({
              code: "AUTHORIZATION_DENIED",
              details: null,
            });
            expect(r.sales.denialCalls, label).toHaveLength(1);
            expect(auditWriteFailures(r.records), label).toHaveLength(1);
            expect(metric.calls, label).toEqual([{ operation: operationId, reason }]);
            expect(text, label).not.toContain(METRIC_FAILURE_MARKER);
            expect(JSON.stringify(r.records), label).not.toContain(METRIC_FAILURE_MARKER);
            storeUntouched(r);
          }
    });

    it(`TC-API-ADM-ENT-SALES-003-040 ${operationId}: a denial that is written and an Administrator's success are not counted`, async () => {
      for (const kind of ["staff_only", "no_role", "admin"] as const) {
        const metric = createRecordingAuditWriteFailureMetrics();
        const r = rigFor(kind, { auditWriteFailures: metric });
        const res = await send(r);
        expect(res.status, kind).toBe(kind === "admin" ? 200 : 403);
        expect(r.sales.denialCalls, kind).toHaveLength(kind === "admin" ? 0 : 1);
        expect(auditWriteFailures(r.records), kind).toEqual([]);
        expect(metric.calls, kind).toEqual([]);
      }
    });
  }
});
