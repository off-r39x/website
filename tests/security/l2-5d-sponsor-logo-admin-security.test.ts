import { describe, expect, it } from "vitest";
import { createRecordingAuditWriteFailureMetrics } from "../harness/api/audit-write-failure-metrics.ts";
import { errorOf } from "../harness/api/owner-order-detail.ts";
import {
  auditWriteFailures,
  bearer,
  capabilityDenials,
  completions,
  createBody,
  createRecordingSponsorLogoStore,
  failClosedOf,
  issueLogoCursor,
  LOGO_DETAIL_ROUTE,
  LOGO_KEY,
  LOGO_PUBLICATION_ROUTE,
  LOGO_ROUTE,
  type LogoOperationId,
  PROFILE_REF,
  patchBody,
  publicationBody,
  publishedLogoRow,
  type RolePrincipalKind,
  ref,
  rolePrincipal,
  type SponsorLogoRig,
  type SponsorLogoRigOptions,
  type SponsorLogoRowLike,
  sponsorLogoRig,
  threeLogos,
  UUID_TEXT,
} from "../harness/api/sponsor-logo-admin-rig.ts";

// PR-L2-5d-1 C1 (TC-API-006-401 and TC-API-006-402, G5): SPEC-060 AR-ROLE-017 (public_content.manage is held by an active
// Administrator only; a read Capability implies no mutation Capability), SPEC-110 §24 / §24.1 / §47.1 (the order of the refusals,
// the five Sponsor Logo Operations), SPEC-140 SEC-AZ-009 / SEC-AZ-010 / SEC-AUTH-014 / SEC-AUTH-015 and SPEC-160 §34 / §36.3 /
// OBS-AUD-005 / OBS-AUD-006 (the Capability denial of a signed-in Actor is audited and the Audit Event and the logs carry no name or
// URL) for API-ADM-CNT-017 and 018, on createApp with a recording Sponsor Logo store (no database). Every refusal asserts the store
// did not read a Logo (TST-GEN-002); the Capability denial of an Actor who has a Business Profile is written as one denial audit
// through the shared `capabilityDenials` store of PR-L2-5-0 (plan G-d-7; target_type PUBLIC_CONTENT, no target reference) and the
// refusals that come before an Actor can be resolved (401, Email not verified, no Profile) write none.
// OPERATIONS holds 017 / 018 (PR-L2-5d-1), 019 / 020 (PR-L2-5d-2) and 021 (PR-L2-5d-3), so that they share every case. The 021
// cases fail until PR-L2-5d-3 C4.
// The denial Audit of 020 records the path reference (lower-cased) as its target. TC-API-006-403 (PR-L2-5d-2) is the mass
// assignment of 019 / 020. Written before the routes exist, so each new case fails until PR-L2-5d-2 C4. Synthetic data only.

type Rig = SponsorLogoRig;
const rigFor = (kind: RolePrincipalKind, options: SponsorLogoRigOptions = {}) =>
  sponsorLogoRig({ principal: () => rolePrincipal(kind), ...options });

const SOME_LOG_REF = ref(0xa01);
/** The headers of a mutation as the reads take them: a given set replaces the Bearer token (`{}` sends none). */
const replacing = (headers: Record<string, string> | undefined) =>
  headers === undefined ? {} : { Authorization: undefined, ...headers };
const OPERATIONS: {
  operationId: LogoOperationId;
  /** The status of an allowed request. */
  ok: number;
  /** The target_ref of the denial Audit: the reads and 019 name none; 020 and 021 name their path reference. */
  targetRef: string | null;
  send: (r: Rig, headers?: Record<string, string>) => Promise<Response>;
}[] = [
  {
    operationId: "API-ADM-CNT-017",
    ok: 200,
    targetRef: null,
    send: (r, headers) => r.listLogos("", headers),
  },
  {
    operationId: "API-ADM-CNT-018",
    ok: 200,
    targetRef: null,
    send: (r, headers) => r.getLogo(SOME_LOG_REF, "", headers),
  },
  {
    operationId: "API-ADM-CNT-019",
    ok: 201,
    targetRef: null,
    send: (r, headers) => r.createLogo(createBody(), LOGO_KEY, replacing(headers)),
  },
  {
    operationId: "API-ADM-CNT-020",
    ok: 200,
    targetRef: SOME_LOG_REF,
    // Upper case in the path, lower case in the Audit (SPEC-110 §9).
    send: (r, headers) =>
      r.patchLogo(SOME_LOG_REF.toUpperCase(), patchBody(), LOGO_KEY, replacing(headers)),
  },
  {
    operationId: "API-ADM-CNT-021",
    ok: 200,
    targetRef: SOME_LOG_REF,
    // The default Logo of the store is a PUBLISHED or DRAFT one; UNPUBLISH and PUBLISH would depend on it, ARCHIVE does not.
    send: (r, headers) =>
      r.changeLogoPublication(
        SOME_LOG_REF.toUpperCase(),
        publicationBody("ARCHIVE"),
        LOGO_KEY,
        replacing(headers),
      ),
  },
];

const errorBody = async (res: Response) =>
  (await res.json()) as {
    data?: unknown;
    error: { code: string; request_id: string; retryable: boolean; details: unknown };
  };
/** No store function that reads or writes a Logo was called (the denial audit goes to the separate `capabilityDenials` store). */
const storeUntouched = (r: Rig) => expect(r.logos.sequence).toEqual([]);

describe("TC-API-006-401 only an active Administrator with public_content.manage reaches the Sponsor Logo Operations; every other signed-in caller is 403 AUTHORIZATION_DENIED before any Logo is read, and the denial is audited once (AR-ROLE-017, SEC-AZ-009, SEC-AZ-010, SEC-AUTH-014, SEC-AUTH-015, TST-AUTH-002, OBS-AUD-005)", () => {
  for (const { operationId, ok, targetRef, send } of OPERATIONS) {
    it(`TC-API-006-401 (a) ${operationId}: a Staff-only Principal and a Principal with no Role are 403 AUTHORIZATION_DENIED (details null, retryable false, no data, no Logo in the body); the store reads no Logo, one CAPABILITY_DENIED event and one authorization fail-closed event are logged`, async () => {
      for (const kind of ["staff_only", "no_role"] as const) {
        const r = rigFor(kind, { store: createRecordingSponsorLogoStore(threeLogos()) });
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
        expect(text, kind).not.toContain(SOME_LOG_REF);
        expect(text, kind).not.toContain("合成スポンサー");
        storeUntouched(r);
        expect(capabilityDenials(r.records), kind).toHaveLength(1);
        expect(failClosedOf(r.records), kind).toEqual([
          { control_category: "authorization", error_code: "AUTHORIZATION_DENIED" },
        ]);
      }
    });

    it(`TC-API-006-401 (b) ${operationId}: the Capability denial is written as one denial audit: the Operation ID, the Actor's Business Profile, actor type STAFF for a Staff-only Principal and AUTHENTICATED_USER for one with no Role, target type PUBLIC_CONTENT and the target reference of the Operation (the path reference of 020 and 021, lower-cased; none otherwise), the request id of the response and an execution id`, async () => {
      for (const [kind, actorType] of [
        ["staff_only", "STAFF"],
        ["no_role", "AUTHENTICATED_USER"],
      ] as const) {
        const r = rigFor(kind);
        const res = await send(r);
        const body = await errorBody(res);
        expect(r.denials.calls, kind).toEqual([
          {
            operationId,
            capability: "public_content.manage",
            requestId: body.error.request_id,
            operationExecutionId: expect.stringMatching(UUID_TEXT),
            actorType,
            actorProfileRef: PROFILE_REF,
            targetType: "PUBLIC_CONTENT",
            targetRef,
          },
        ]);
      }
    });

    it(`TC-API-006-401 (c) ${operationId}: a plain Administrator and one who also holds the Staff Role are allowed: no CAPABILITY_DENIED event, no fail-closed event and no denial audit, and the Operation reaches the store`, async () => {
      for (const kind of ["admin", "admin_and_staff"] as const) {
        const r = rigFor(kind, { store: createRecordingSponsorLogoStore(threeLogos()) });
        const res = await send(r);
        expect(res.status, kind).toBe(ok);
        expect(capabilityDenials(r.records), kind).toEqual([]);
        expect(failClosedOf(r.records), kind).toEqual([]);
        expect(r.denials.calls, kind).toEqual([]);
        expect(r.logos.sequence, kind).toHaveLength(1);
      }
    });

    it(`TC-API-006-401 (d) ${operationId}: a refusal before an Actor can be resolved writes no denial audit and reads nothing: no token (401 AUTHENTICATION_REQUIRED), a token that does not verify, an Email that is not verified (403 EMAIL_VERIFICATION_REQUIRED) and a verified Principal with no Business Profile (403 AUTHORIZATION_DENIED)`, async () => {
      const none = rigFor("admin");
      const unauthenticated = await send(none, {});
      expect(unauthenticated.status).toBe(401);
      expect((await errorBody(unauthenticated)).error.code).toBe("AUTHENTICATION_REQUIRED");
      const bad = await send(none, { Authorization: "Bearer e30.e30.YmFk" });
      expect(bad.status).toBe(401);
      expect(none.denials.calls).toEqual([]);
      storeUntouched(none);
      expect(none.principalReads()).toBe(0);

      const unverified = rigFor("admin_unverified");
      const email = await send(unverified);
      expect(email.status).toBe(403);
      expect((await errorBody(email)).error.code).toBe("EMAIL_VERIFICATION_REQUIRED");
      expect(unverified.denials.calls).toEqual([]);
      storeUntouched(unverified);

      const noProfile = rigFor("admin_no_profile");
      const profile = await send(noProfile);
      expect(profile.status).toBe(403);
      expect((await errorBody(profile)).error.code).toBe("AUTHORIZATION_DENIED");
      expect(noProfile.denials.calls).toEqual([]);
      storeUntouched(noProfile);
    });

    it(`TC-API-006-401 (e) ${operationId}: the Role is evaluated on every request from the Principal source, never remembered: after the Administrator Role is revoked the next request is 403 and audited, and the Operation does not reach the store again (AR-ROLE-005, AR-ROLE-010, INV-010-08)`, async () => {
      let kind: RolePrincipalKind = "admin";
      const r = sponsorLogoRig({
        principal: () => rolePrincipal(kind),
        store: createRecordingSponsorLogoStore(threeLogos()),
      });
      expect((await send(r)).status).toBe(ok);
      const reached = r.logos.sequence.length;
      expect(reached).toBe(1);
      r.trs.store.advance(11_000);
      kind = "staff_only";
      const after = await send(r);
      expect(after.status).toBe(403);
      expect((await errorBody(after)).error.code).toBe("AUTHORIZATION_DENIED");
      expect(r.logos.sequence).toHaveLength(reached);
      expect(r.denials.calls).toHaveLength(1);
      expect(r.principalReads()).toBe(2);
      kind = "admin";
      r.trs.store.advance(11_000);
      expect((await send(r)).status).toBe(ok);
    });

    // The failure modes of the shared denial store: a `failed` temporary result, a `failed` unexpected result and an exception.
    const FAULTS = ["temporary", "throws", "unexpected"] as const;
    for (const fault of FAULTS)
      it(`TC-API-006-401 (f) ${operationId}: a denial audit that cannot be written (${fault}) does not change the answer: the refusal stays 403 AUTHORIZATION_DENIED and observability.audit.write_failed is logged once (SPEC-160 §36.3, TST-OBS-005, FP.AUDIT.INSERT_FAILURE)`, async () => {
        const r = rigFor("staff_only");
        r.denials.setMode(fault);
        const res = await send(r);
        expect(res.status).toBe(403);
        expect((await errorBody(res)).error).toMatchObject({
          code: "AUTHORIZATION_DENIED",
          details: null,
        });
        storeUntouched(r);
        const failures = auditWriteFailures(r.records);
        expect(failures).toHaveLength(1);
        expect(r.denials.calls).toHaveLength(1);
        if (fault === "temporary") {
          expect(failures[0]?.failure_class).toBe("TEMPORARY_FAILURE");
          expect(failures[0]?.error_code).toBeUndefined();
        } else {
          expect(failures[0]).toHaveProperty("failure_class", null);
          expect(failures[0]?.error_code).toBe("UNEXPECTED_INTERNAL_ERROR");
        }
      });
  }

  it("TC-API-006-401 (g) the Capability is judged before the query, the cursor and the path: a caller without it gets 403 (never 400) for a bad query, an unknown parameter, a forged cursor and a good cursor on 017 and for a malformed reference and a query on 018, and the store reads nothing", async () => {
    const good = issueLogoCursor({ sortOrder: 20, logoRef: ref(0xa05) });
    for (const kind of ["no_role", "staff_only"] as const) {
      for (const query of [
        "?limit=0",
        "?foo=1",
        "?state=DELETED",
        "?cursor=forged",
        `?cursor=${good}`,
        `?state=DRAFT&cursor=${good}`,
        "?sort=sort_order",
      ]) {
        const r = rigFor(kind);
        const res = await r.listLogos(query);
        expect(res.status, `${kind} ${query}`).toBe(403);
        expect((await errorOf(res)).code, `${kind} ${query}`).toBe("AUTHORIZATION_DENIED");
        storeUntouched(r);
      }
      for (const [path, query] of [
        ["not-a-uuid", ""],
        ["00000000-0000-0000-0000-000000000000", ""],
        [ref(0xa01), "?foo=1"],
        [ref(0xa01).toUpperCase(), "?state=DRAFT"],
      ] as const) {
        const r = rigFor(kind);
        const res = await r.getLogo(path, query);
        expect(res.status, `${kind} ${path}${query}`).toBe(403);
        expect((await errorOf(res)).code, `${kind} ${path}${query}`).toBe("AUTHORIZATION_DENIED");
        storeUntouched(r);
      }
    }
  });

  it("TC-API-006-401 (h) what the request says does not decide who the Actor is: a header, a query or a path naming a Role, a Capability or another Profile does not turn a Staff-only Principal into an Administrator (DEV-API-005, AR-ROLE-004, TST-API-002)", async () => {
    const r = rigFor("staff_only", { store: createRecordingSponsorLogoStore(threeLogos()) });
    const headers = {
      ...bearer,
      "X-Role": "ADMINISTRATOR",
      "X-Capabilities": "public_content.manage",
      "X-Profile-Ref": ref(0x900),
    };
    const list = await r.listLogos("?state=DRAFT", headers);
    expect(list.status).toBe(403);
    r.trs.store.advance(11_000);
    const one = await r.getLogo(ref(0xa01), "", headers);
    expect(one.status).toBe(403);
    storeUntouched(r);
    expect(r.denials.calls.map((call) => call.actorProfileRef)).toEqual([PROFILE_REF, PROFILE_REF]);
  });

  it("TC-API-006-401 (i) role_assignment.manage is not public_content.manage and a Staff Role grants neither: a Principal whose only authority is a Staff Role reads no Logo, and the refusals leave the store as it was for the next Administrator", async () => {
    const store = createRecordingSponsorLogoStore(threeLogos());
    const refused = sponsorLogoRig({ store, principal: () => rolePrincipal("staff_only") });
    await refused.listLogos();
    await refused.getLogo(ref(0xa01));
    const allowed = sponsorLogoRig({ store });
    const res = await allowed.listLogos();
    expect(res.status).toBe(200);
    expect(
      (await res.json()).data.items.map((item: { logo_ref: string }) => item.logo_ref),
    ).toEqual([ref(0xa01), ref(0xa02), ref(0xa03)]);
    expect(store.listCalls).toHaveLength(1);
    expect(store.detailCalls).toEqual([]);
  });
});

// Names, hosts and URLs the store holds: none of them may reach a log line or an error body (SPEC-110 §47.1 / OBS-AUD-006: the
// name, the image URL and the link URL are never copied to the Audit or the logs).
const NAME = "合成スポンサー機密";
const IMAGE_HOST = "image-secret.example.com";
const LINK_HOST = "link-secret.example.com";
const marked = (n: number, overrides: Partial<SponsorLogoRowLike> = {}) =>
  publishedLogoRow(n, {
    displayName: `${NAME}${n}`,
    imageUrl: `https://${IMAGE_HOST}/path-${n}/logo.png`,
    linkUrl: `https://${LINK_HOST}/path-${n}`,
    ...overrides,
  });
const MARKERS = [NAME, IMAGE_HOST, LINK_HOST, "path-1", "logo.png"];
// What a mutation request carries: none of it may reach a log line or an error body either.
const EXPECTED_AT = "2031-07-08T09:10:11.987Z";
const SECRET_KEY = "synthetic-secret-key-0402";
const REQUEST_MARKERS = [...MARKERS, EXPECTED_AT, SECRET_KEY];
const markedValues = {
  display_name: `${NAME}9`,
  image_url: `https://${IMAGE_HOST}/path-1/logo.png`,
  link_url: `https://${LINK_HOST}/path-1`,
};
const markedCreate = (r: Rig, overrides: Record<string, unknown> = {}) =>
  r.createLogo({ ...markedValues, ...overrides }, SECRET_KEY);
const markedPatch = (r: Rig, overrides: Record<string, unknown> = {}) =>
  r.patchLogo(
    ref(0xa01),
    { ...markedValues, expected_updated_at: EXPECTED_AT, ...overrides },
    SECRET_KEY,
  );
const markedPublication = (r: Rig, overrides: Record<string, unknown> = {}) =>
  r.changeLogoPublication(
    ref(0xa01),
    publicationBody("ARCHIVE", EXPECTED_AT, overrides),
    SECRET_KEY,
  );
const MUTATION_CASES: {
  label: string;
  arrange?: (r: Rig) => void;
  run: (r: Rig) => Promise<Response>;
  status: number;
  /** The http_route of the completion record; the two CRUD templates when absent. */
  route?: string;
}[] = [
  { label: "019 201", run: (r) => markedCreate(r), status: 201 },
  { label: "019 400 body", run: (r) => markedCreate(r, { foo: 1 }), status: 400 },
  { label: "020 200", run: (r) => markedPatch(r), status: 200 },
  { label: "020 400 body", run: (r) => markedPatch(r, { state: "PUBLISHED" }), status: 400 },
  ...(
    [
      ["no_event", 409],
      ["reused", 409],
      ["origin", 422],
      ["misconfigured", 503],
      ["unavailable", 503],
      ["commit_unknown", 503],
      ["multiple_events", 500],
      ["stored_value_invalid", 500],
    ] as const
  ).map(([planned, status]) => ({
    label: `019 ${status} ${planned}`,
    arrange: (r: Rig) => r.logos.setCreate({ status: planned }),
    run: (r: Rig) => markedCreate(r),
    status,
  })),
  ...(
    [
      ["not_found", 404],
      ["conflict", 409],
      ["origin", 422],
      ["misconfigured", 503],
      ["unavailable", 503],
      ["stored_value_invalid", 500],
    ] as const
  ).map(([planned, status]) => ({
    label: `020 ${status} ${planned}`,
    arrange: (r: Rig) => r.logos.setUpdate({ status: planned }),
    run: (r: Rig) => markedPatch(r),
    status,
  })),
  {
    label: "019 500 audit_write_failed",
    arrange: (r) => r.logos.setCreate({ status: "audit_write_failed", failure: "unexpected" }),
    run: (r) => markedCreate(r),
    status: 500,
  },
  {
    label: "020 503 audit_write_failed",
    arrange: (r) => r.logos.setUpdate({ status: "audit_write_failed", failure: "temporary" }),
    run: (r) => markedPatch(r),
    status: 503,
  },
  {
    label: "019 500 store throws",
    arrange: (r) => r.logos.inject("LOGO.STORE_THROWS"),
    run: (r) => markedCreate(r),
    status: 500,
  },
  {
    label: "020 500 store throws",
    arrange: (r) => r.logos.inject("LOGO.STORE_THROWS"),
    run: (r) => markedPatch(r),
    status: 500,
  },
  ...[
    { label: "021 200", run: (r: Rig) => markedPublication(r), status: 200 },
    { label: "021 400 body", run: (r: Rig) => markedPublication(r, { foo: 1 }), status: 400 },
    ...(
      [
        ["reused", 409],
        ["not_found", 404],
        ["conflict", 409],
        ["not_publishable", 422],
        ["origin", 422],
        ["misconfigured", 503],
        ["unavailable", 503],
        ["commit_unknown", 503],
        ["stored_value_invalid", 500],
      ] as const
    ).map(([planned, status]) => ({
      label: `021 ${status} ${planned}`,
      arrange: (r: Rig) => r.logos.setPublication({ status: planned }),
      run: (r: Rig) => markedPublication(r),
      status,
    })),
    {
      label: "021 503 audit_write_failed",
      arrange: (r: Rig) =>
        r.logos.setPublication({ status: "audit_write_failed", failure: "temporary" }),
      run: (r: Rig) => markedPublication(r),
      status: 503,
    },
    {
      label: "021 500 store throws",
      arrange: (r: Rig) => r.logos.inject("LOGO.STORE_THROWS"),
      run: (r: Rig) => markedPublication(r),
      status: 500,
    },
  ].map((entry) => ({ ...entry, route: LOGO_PUBLICATION_ROUTE })),
];

describe("TC-API-006-402 no log line and no error body carries a Logo's name, image URL, link URL or host, whatever the answer was (SPEC-110 §47.1, §56, OBS-AUD-006, SEC-WEB-026, SEC-API-029)", () => {
  const cases: {
    label: string;
    arrange?: (r: Rig) => void;
    run: (r: Rig) => Promise<Response>;
    status: number;
  }[] = [
    { label: "017 200", run: (r) => r.listLogos(), status: 200 },
    { label: "017 200 filtered", run: (r) => r.listLogos("?state=PUBLISHED&limit=1"), status: 200 },
    { label: "018 200", run: (r) => r.getLogo(ref(0xa01)), status: 200 },
    { label: "017 400 query", run: (r) => r.listLogos("?foo=1"), status: 400 },
    { label: "018 400 reference", run: (r) => r.getLogo("not-a-uuid"), status: 400 },
    { label: "018 404", run: (r) => r.getLogo(ref(0xaff)), status: 404 },
    {
      label: "017 503 unavailable",
      arrange: (r) => r.logos.inject("FP.DB.INSIDE_STATEMENT"),
      run: (r) => r.listLogos(),
      status: 503,
    },
    {
      label: "018 503 unavailable",
      arrange: (r) => r.logos.inject("FP.DB.INSIDE_STATEMENT"),
      run: (r) => r.getLogo(ref(0xa01)),
      status: 503,
    },
    {
      label: "017 500 throws",
      arrange: (r) => r.logos.inject("LOGO.STORE_THROWS"),
      run: (r) => r.listLogos(),
      status: 500,
    },
    {
      label: "018 500 row that does not fit the schema",
      arrange: (r) => r.logos.setDetail({ kind: "found", logo: marked(1, { sortOrder: -1 }) }),
      run: (r) => r.getLogo(ref(0xa01)),
      status: 500,
    },
    {
      label: "017 500 row that does not fit the schema",
      arrange: (r) =>
        r.logos.setList({
          kind: "listed",
          logos: [marked(1, { state: "X" as never })],
          hasMore: false,
          lookahead: null,
        }),
      run: (r) => r.listLogos(),
      status: 500,
    },
    {
      label: "017 500 two Events",
      arrange: (r) => r.logos.setList({ kind: "multiple_events" }),
      run: (r) => r.listLogos(),
      status: 500,
    },
    {
      label: "018 500 URL shape",
      arrange: (r) =>
        r.logos.setDetail({
          kind: "found",
          logo: marked(1, { imageUrl: `http://${IMAGE_HOST}/path-1/logo.png` }),
        }),
      run: (r) => r.getLogo(ref(0xa01)),
      status: 500,
    },
    {
      label: "017 500 URL shape",
      arrange: (r) =>
        r.logos.setList({
          kind: "listed",
          logos: [marked(1, { imageUrl: `http://${IMAGE_HOST}/path-1/logo.png` })],
          hasMore: false,
          lookahead: null,
        }),
      run: (r) => r.listLogos(),
      status: 500,
    },
    {
      label: "018 500 two Events",
      arrange: (r) => r.logos.setDetail({ kind: "multiple_events" }),
      run: (r) => r.getLogo(ref(0xa01)),
      status: 500,
    },
  ];
  for (const { label, arrange, run, status } of cases)
    it(`TC-API-006-402 ${label}: the log lines${status === 200 ? "" : " and the error body"} hold no name, URL or host of a Logo, and the completion record names the route template, never the reference`, async () => {
      const r = sponsorLogoRig({
        store: createRecordingSponsorLogoStore([marked(1), marked(2), marked(3)]),
      });
      arrange?.(r);
      const res = await run(r);
      expect(res.status, label).toBe(status);
      const body = await res.text();
      const logged = r.lines.join("\n");
      for (const marker of MARKERS) {
        expect(logged, `${label}: log has ${marker}`).not.toContain(marker);
        if (status !== 200) expect(body, `${label}: body has ${marker}`).not.toContain(marker);
      }
      const done = completions(r.records);
      expect(done, label).toHaveLength(1);
      expect([LOGO_ROUTE, LOGO_DETAIL_ROUTE], label).toContain(done[0]?.http_route);
      expect(JSON.stringify(done[0]), label).not.toContain(ref(0xa01));
      expect(done[0]?.http_status, label).toBe(status);
    });

  for (const { label, arrange, run, status, route } of MUTATION_CASES)
    it(`TC-API-006-402 ${label}: the log lines${status < 300 ? "" : " and the error body"} hold no name, URL, host, expected_updated_at or Idempotency-Key of the request, and the completion record names the route template`, async () => {
      const r = sponsorLogoRig({
        store: createRecordingSponsorLogoStore([marked(1), marked(2)]),
      });
      arrange?.(r);
      const res = await run(r);
      expect(res.status, label).toBe(status);
      const body = await res.text();
      const logged = r.lines.join("\n");
      for (const marker of REQUEST_MARKERS) {
        expect(logged, `${label}: log has ${marker}`).not.toContain(marker);
        if (status >= 300) expect(body, `${label}: body has ${marker}`).not.toContain(marker);
      }
      const done = completions(r.records);
      expect(done, label).toHaveLength(1);
      expect(route ? [route] : [LOGO_ROUTE, LOGO_DETAIL_ROUTE], label).toContain(
        done[0]?.http_route,
      );
      expect(JSON.stringify(done[0]), label).not.toContain(ref(0xa01));
      expect(done[0]?.http_status, label).toBe(status);
    });

  for (const { operationId, ok, send } of OPERATIONS) {
    for (const [mode, reason] of [
      ["temporary", "temporary_failure"],
      ["unexpected", "unexpected_error"],
      ["throws", "unexpected_error"],
    ] as const)
      it(`TC-API-006-402 ${operationId}: a denial Audit that cannot be written (${mode}) is counted once in r39x_audit_write_failures_total with the Operation and reason ${reason}, and the refusal stays 403 AUTHORIZATION_DENIED (SPEC-160 §36.3, §42)`, async () => {
        for (const kind of ["staff_only", "no_role"] as const) {
          const metrics = createRecordingAuditWriteFailureMetrics();
          const r = rigFor(kind, { denialWriteMetrics: metrics });
          r.denials.setMode(mode);
          const res = await send(r);
          expect(res.status, kind).toBe(403);
          expect((await errorBody(res)).error, kind).toMatchObject({
            code: "AUTHORIZATION_DENIED",
            details: null,
            retryable: false,
          });
          storeUntouched(r);
          expect(auditWriteFailures(r.records), kind).toHaveLength(1);
          expect(metrics.calls, kind).toEqual([{ operation: operationId, reason }]);
        }
      });

    it(`TC-API-006-402 ${operationId}: r39x_audit_write_failures_total is not counted when the denial Audit is written, nor for an Administrator (SPEC-160 §36.3)`, async () => {
      const metrics = createRecordingAuditWriteFailureMetrics();
      const written = rigFor("staff_only", { denialWriteMetrics: metrics });
      expect((await send(written)).status).toBe(403);
      expect(written.denials.calls).toHaveLength(1);

      const admin = rigFor("admin", {
        denialWriteMetrics: metrics,
        store: createRecordingSponsorLogoStore(threeLogos()),
      });
      admin.denials.setMode("temporary");
      expect((await send(admin)).status).toBe(ok);
      expect(admin.denials.calls).toEqual([]);
      expect(metrics.calls).toEqual([]);
    });
  }

  it("TC-API-006-402 a Capability denial and its Audit input hold no Logo content: the refusal body and the denial audit call carry no name, URL, host or reference of a Logo", async () => {
    const r = sponsorLogoRig({
      principal: () => rolePrincipal("staff_only"),
      store: createRecordingSponsorLogoStore([marked(1)]),
    });
    const res = await r.getLogo(ref(0xa01), "");
    expect(res.status).toBe(403);
    const text = await res.text();
    const audit = JSON.stringify(r.denials.calls);
    const logged = r.lines.join("\n");
    for (const marker of [...MARKERS, ref(0xa01)]) {
      expect(text, marker).not.toContain(marker);
      expect(audit, marker).not.toContain(marker);
      expect(logged, marker).not.toContain(marker);
    }
  });

  it("TC-API-006-402 the answer shows the Logo to the Administrator only: the 200 body holds the name and URLs (it is the Operation) but no Internal ID, no Event reference and no Email, Auth Subject or Profile display name", async () => {
    const r = sponsorLogoRig({ store: createRecordingSponsorLogoStore([marked(1)]) });
    const res = await r.listLogos();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(NAME);
    for (const forbidden of ["event_id", "event_ref", '"id"', "email", "auth_subject", "profile"])
      expect(text, forbidden).not.toContain(forbidden);
  });
});

describe("TC-API-006-403 the bodies of API-ADM-CNT-019 / 020 cannot assign the Publication State, the publication time, the Event or an identifier (SPEC-110 §54, §46, §47.1, TST-API-002)", () => {
  const FIELDS: [string, unknown][] = [
    ["state", "PUBLISHED"],
    ["published_at", "2026-12-03T00:00:00.000Z"],
    ["event_id", "1"],
    ["id", "1"],
    ["logo_ref", ref(0xa02)],
  ];
  for (const [field, value] of FIELDS)
    it(`TC-API-006-403 a ${field} in the body of 019 or 020 is 400 VALIDATION_FAILED and the store is not called`, async () => {
      for (const send of [
        (r: Rig) => r.createLogo(createBody({ [field]: value })),
        (r: Rig) => r.patchLogo(ref(0xa01), patchBody({ [field]: value })),
      ]) {
        const r = sponsorLogoRig({ store: createRecordingSponsorLogoStore(threeLogos()) });
        const res = await send(r);
        expect(res.status).toBe(400);
        expect((await errorBody(res)).error).toMatchObject({
          code: "VALIDATION_FAILED",
          details: null,
        });
        storeUntouched(r);
      }
    });
});

describe("TC-API-006-403 the body of API-ADM-CNT-021 cannot assign the Publication State, the publication time, the Event or an identifier: only the action decides (SPEC-110 §54, §47.1, TST-API-002)", () => {
  const FIELDS: [string, unknown][] = [
    ["state", "PUBLISHED"],
    ["published_at", "2026-12-03T00:00:00.000Z"],
    ["event_id", "1"],
    ["id", "1"],
    ["logo_ref", ref(0xa02)],
    ["display_name", "合成スポンサー"],
    ["image_url", "https://logos.example.com/a.png"],
    ["link_url", null],
    ["sort_order", 1],
  ];
  for (const [field, value] of FIELDS)
    it(`TC-API-006-403 a ${field} in the body of 021 is 400 VALIDATION_FAILED and the store is not called`, async () => {
      const r = sponsorLogoRig({ store: createRecordingSponsorLogoStore(threeLogos()) });
      const res = await r.changeLogoPublication(
        ref(0xa01),
        publicationBody("PUBLISH", undefined, { [field]: value }),
      );
      expect(res.status).toBe(400);
      expect((await errorBody(res)).error).toMatchObject({
        code: "VALIDATION_FAILED",
        details: null,
      });
      storeUntouched(r);
    });
});
