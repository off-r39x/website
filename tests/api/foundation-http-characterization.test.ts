// PR-S0-1b C1: characterization of the current HTTP behavior of apps/api, so that the file split
// (middleware/*, routes/*, rpc.ts) can be shown to change nothing. This file is NOT edited by the
// split. Every expected value below was recorded by running the pre-split code; random values
// (X-Request-Id, operation_execution_id, duration_ms, timestamp) are checked by shape and replaced
// with a placeholder before the literal comparison. Synthetic data only.
// Revised after SPEC-110 v2.6.0 (§17 adoption of a canonical incoming X-Request-Id, §24.1 order of
// the Email verified check): those expectations changed by the specification, not by the split.
// See the TC-SEC-API-023-001 and TC-SEC-ABU-017-001 titles.
// Revised again for PR-L2-1a (API-AUTH-002 / API-AUTH-004, SPEC-110 §25): GET and PATCH
// /api/v1/self/profile are new registered routes, so the http_route list (TC-TST-OBS-001-001) and the
// mounted route list (TC-DEV-API-002-002) gain them. Those expectations changed by the specification;
// every other recorded value is untouched.
// Revised for PR-L2-3 (API-PUB-001..005, API-PUB-012, SPEC-110 section 26.1): the six public read routes are
// registered, so the http_route list (TC-TST-OBS-001-001) and the mounted route list (TC-DEV-API-002-002)
// gain them and the "no public path" check becomes "no public path but the six". These expectations
// changed by the specification, not by the implementation; every other recorded value is untouched.
// Revised again for PR-L2-1b (API-AUTH-003, SPEC-110 §25): POST /api/v1/self/profile/provision is a new
// registered route (20 http_route templates; its guard, body validator and handler entries). Those
// expectations changed by the specification, not by the implementation. With both PR-L2-3 and
// PR-L2-1b merged, http_route takes 26 templates.
// Revised for PR-GK-4 (API-PUB-010 / 011, SPEC-110 section 26.2): the two Goods public read routes are
// registered after API-PUB-012 (28 http_route templates, the mounted route list and the public path
// allowlist gain them). Those expectations changed by the specification, not by the implementation.
// Revised for PR-GK-5 (API-PUB-006..009, SPEC-110 §26.3, UCR-110-029): the four Karaoke public read routes are
// registered after API-PUB-011 (GET /api/v1/public/karaoke/sales, /karaoke/days/:date/buckets, /karaoke/days/:date/slots and
// /karaoke/slots/:slot_ref), so the http_route list (TC-TST-OBS-001-001) takes four more templates (40 in all), the mounted
// route list (TC-DEV-API-002-002) gains their guard, query validator and handler entries and the public path allowlist
// gains the four paths. These expectations changed by the specification (UCR-110-029), not by the implementation; every
// other recorded value is untouched.
// Revised for PR-L1-2b (API-PUR-ELG-001, SPEC-110 §28): POST /api/v1/self/purchases/eligibility is a new
// registered route (a guard, a body validator and a handler entry, mounted after the profile routes), so the
// http_route list (TC-TST-OBS-001-001) takes 29 templates with PR-GK-4's two Goods routes, and the mounted
// route list (TC-DEV-API-002-002) gains it. These expectations changed by the specification (a new Operation), not by the implementation; every
// other recorded value is untouched.
// Revised for PR-L1-2d (API-PUR-ENTRY-001, SPEC-110 API-PUR-ENTRY-001): POST /api/v1/self/purchases/entry is a new
// route that is registered only for an app given a `purchaseStart` dependency (plan D-7), so the http_route list
// (TC-TST-OBS-001-001) takes 30 templates, the mounted route lists of an app without the dependency are unchanged,
// and a case for an app with it is added (TC-DEV-API-002-002: a guard, a body validator, an admission and a handler
// entry). These expectations changed by the specification (a new Operation), not by the implementation; every other
// recorded value is untouched.
// Revised for PR-L1-2d-2 (API-PUR-CART-001, SPEC-110 API-PUR-CART-001): POST /api/v1/self/purchases/cart is registered
// by the same `purchaseStart` dependency, so the http_route list (TC-TST-OBS-001-001) takes 31 templates and the mounted
// route list of an app with the dependency (TC-DEV-API-002-002) gains the four entries of the Cart route. These
// expectations changed by the specification (a new Operation), not by the implementation.
// Revised for PR-L1-2e-1a (API-ORD-003, SPEC-110 §31, UCR-110-019): GET /api/v1/self/orders/:order_ref is a new route of
// the base registry (a guard and a handler entry, mounted after the purchase eligibility route; no query validator,
// because the Operation reads no query), so the http_route list (TC-TST-OBS-001-001) takes 32 templates and the mounted
// route list (TC-DEV-API-002-002) gains the two entries. These expectations changed by the specification (a new
// Operation), not by the implementation; every other recorded value is untouched.
// Revised for PR-L1-2e-1b (API-ORD-001, SPEC-110 §31, UCR-110-019): GET /api/v1/self/orders is the first list route of the
// base registry (mounted after the order detail in the same builder: a guard, a query validator and a handler entry), so
// `/api/v1/self/orders` is no longer a path without an Operation (TC-SEC-API-022-001), the http_route list
// (TC-TST-OBS-001-001) takes 33 templates and the mounted route list (TC-DEV-API-002-002) gains the three entries. The rig
// gives the app its list cursor key. These expectations changed by the specification (a new Operation), not by the
// implementation; every other recorded value is untouched.
// Revised for PR-L1-2e-3 (API-ORD-002, SPEC-110 §30): POST /api/v1/self/orders/{order_ref}/cancel is registered only for an app
// given an `orderCancellation` dependency (the Provider port and the store, plan D-2 (7), Q8-A), so the http_route list
// (TC-TST-OBS-001-001) takes 34 templates, the mounted route lists of an app without the dependency are unchanged, and a case
// for an app with it is added (TC-DEV-API-002-002: POST entries on that path only; their number is the implementation's, so
// the case asserts that it is at least a guard, a body validator and a handler). These expectations changed by the
// specification (a new Operation), not by the implementation; every other recorded value is untouched.
// Revised for PR-L2-4a (API-ADM-ROL-001, SPEC-110 §48, UCR-110-024): GET /api/v1/admin/role-assignments is the first admin
// route of the base registry (mounted after the self routes, before the auth proxy; always, as the app without its store answers
// 503), so `/api/v1/admin/role-assignments` is no longer a path without an Operation, the http_route list (TC-TST-OBS-001-001)
// takes 35 templates and the mounted route list (TC-DEV-API-002-002) gains the entries of that one path (their number is the
// implementation's, so a case asserts that it is at least a guard, a query validator and a handler, GET only). The rig gives
// the app a Role Assignment store. These expectations changed by the specification (a new Operation), not by the
// implementation; every other recorded value is untouched.
// Revised for PR-L2-4b (API-ADM-ROL-002 / API-ADM-ROL-003, SPEC-110 §48, UCR-110-024): POST /api/v1/admin/role-assignments and
// POST /api/v1/admin/role-assignments/:role_assignment_ref/deactivate are registered after the list in the same admin builder
// (always mounted: the app without its Role Assignment store answers 503), so the http_route list (TC-TST-OBS-001-001) takes 36
// templates (the grant shares the list's path template) and the mounted route list (TC-DEV-API-002-002) gains the entries of the two paths (a guard, a body validator, an
// admission and a handler for the grant; a guard, a reference check, an admission and a handler for the deactivation). The admin
// paths are exactly those three. These expectations changed by the specification (new Operations), not by the implementation.
// Revised for PR-L2-6 (API-ADM-ENT-SALES-001 / 002 / 003, SPEC-110 §48.1): GET /api/v1/admin/entry-offerings and GET and PATCH
// /api/v1/admin/entry-offerings/:offering_ref are added, so the http_route list takes two more templates (42 in all with the four of PR-GK-5, before PR-L2-5d-1) and the admin paths are those five
// (3 + 3 + 5 entries mounted before the Role Assignment builder). Changed by the specification (new Operations), not by the implementation.
// Revised for PR-L2-5d-1 (API-ADM-CNT-017 / API-ADM-CNT-018, SPEC-110 §47.1): GET /api/v1/admin/sponsor-logos and
// GET /api/v1/admin/sponsor-logos/:logo_ref are mounted by the admin content builder, before the Role Assignment builder (always
// mounted: the app without its Sponsor Logo store answers 503), so the http_route list (TC-TST-OBS-001-001) takes 42 templates
// (38 without the four Karaoke templates of PR-GK-5); the route table of TC-DEV-API-002-002 is not asserted for them here
// (TC-API-006-302 owns the Sponsor Logo routes). The admin paths are those five.
// These expectations changed by the specification (new Operations), not by the implementation.
// Revised for PR-L2-5d-3 (API-ADM-CNT-021, SPEC-110 §47.1): POST /api/v1/admin/sponsor-logos/:logo_ref/publication is mounted
// with the other Sponsor Logo routes, so the http_route list (TC-TST-OBS-001-001) takes 54 templates with the three of PR-L2-5c-3 and the three of PR-L2-5b-3 (row 4y, a publication 403).
// Revised for PR-L2-5c-1 (API-ADM-CNT-009 / API-ADM-CNT-010, SPEC-110 §46): GET /api/v1/admin/announcements and GET
// /api/v1/admin/announcements/:announcement_ref are always mounted (the app without its Announcement store answers 503), so with
// the two Sponsor Logo reads of PR-L2-5d-1 the http_route list (TC-TST-OBS-001-001) takes 44 templates. The route table of
// TC-DEV-API-002-002 is not asserted for them here (TC-API-ADM-CNT-009-002 owns the registry entries). The admin paths are those
// seven. These expectations changed by the specification (new Operations), not by the implementation.
// Merged (PR-L2-6 after PR-L2-5d-1, PR-L2-5c-1, PR-L2-5a and PR-L2-5b-1 on dev): the two Entry Offering admin templates of PR-L2-6
// make 49 templates (36 + four of PR-GK-5 + two each of PR-L2-6, PR-L2-5d-1, PR-L2-5c-1 and PR-L2-5b-1 + one of PR-L2-5a). The
// no-Role 403 rows of PR-L2-6 are 4s and 4t (4m and 4n are the Sponsor Logo rows, 4o and 4p the Event rows of PR-L2-5a, 4q and
// 4r the FAQ rows of PR-L2-5b-1).
// Revised for PR-L2-5b-1 (API-ADM-CNT-003 / API-ADM-CNT-004, SPEC-110 §46): GET /api/v1/admin/faqs and
// GET /api/v1/admin/faqs/:faq_ref are mounted after the admin content builder (always mounted: the app without its FAQ store
// answers 503), so the http_route list (TC-TST-OBS-001-001) takes 47 templates with the two Announcement reads of PR-L2-5c-1 and the admin Event template of PR-L2-5a (rows 4q and 4r, a FAQ list and a FAQ detail 403);
// the route table of TC-DEV-API-002-002 is not asserted for them here (TC-API-ADM-CNT-003-006 owns the FAQ routes). The admin
// paths are those nine and the Event path of PR-L2-5a. These expectations changed by the specification (new Operations), not by the implementation.
// Revised for PR-L2-5c-2 (API-ADM-CNT-011 / API-ADM-CNT-012): POST /api/v1/admin/announcements and PATCH
// /api/v1/admin/announcements/:announcement_ref share the templates of the reads, so they add no http_route template (47 with PR-L2-5b-1's and PR-L2-5a's);
// two 403 rows cover the two new methods. These expectations changed by the specification (new Operations).
// Revised for PR-L2-5c-3 (API-ADM-CNT-013 / 014 / 016, SPEC-110 §46, §46.1): POST
// /api/v1/admin/announcements/:announcement_ref/publish, /archive and /restore-draft are three new templates, so the
// http_route list (TC-TST-OBS-001-001) takes 50 templates, with one 403 row each (4w, 4x, 4z; the Capability is judged
// before the body). These expectations changed by the specification (new Operations), not by the implementation.
// Revised for PR-L2-5b-2 (API-ADM-CNT-005 / API-ADM-CNT-006): POST /api/v1/admin/faqs and PATCH /api/v1/admin/faqs/:faq_ref
// share the templates of the reads, so they add no http_route template; rows 4aa and 4ab cover the two new methods with a
// 403. These expectations changed by the specification (new Operations).
// Revised for PR-L2-5b-3 (API-ADM-CNT-007 / 008 / 015, SPEC-110 §46, §46.1): POST
// /api/v1/admin/faqs/:faq_ref/publish, /archive and /restore-draft are three new templates, so the http_route list
// (TC-TST-OBS-001-001) takes 53 templates, with one 403 row each (4ac, 4ad, 4ae; the Capability is judged before the body).
// These expectations changed by the specification (new Operations), not by the implementation.
// PR #151 review: SPEC-110 section 21, an unmatched path is 404 whatever the Origin; SPEC-140 section 29.2 applies to
// state-changing requests only. So a POST to the webhook path (no Operation) with no Origin is 404 (TC-SEC-API-022-001),
// not 403; a different Origin is still 403. This expectation changed by the specification, not by the implementation.
// 仕様による変更（PR-L1-5b、UCR-110-034）: GET /api/v1/self/entry-tickets (API-TKT-001) and GET
// /api/v1/self/entry-tickets/:ticket_ref (API-TKT-002) are always mounted (the app without its Ticket store answers 503),
// after the owner Order routes and before the admin builders: three entries for the list (guard, query validator, handler)
// and two for the detail (guard, handler). The mounted route lists of TC-DEV-API-002-002 and its self path allowlist gain
// them; every other recorded value is untouched. PR-L1-5b adds the two owner Entry Ticket templates (API-TKT-001 / 002,
// UCR-110-034) to the http_route list (TC-TST-OBS-001-001), 56 in all, with one 200 row each; the rig gives the app an owner
// Ticket store.
// 仕様による変更（PR-L1-5c、UCR-110-035）: GET /api/v1/self/entry-tickets/:ticket_ref/qr (API-TKT-003) is always mounted (503
// without its QR dependency), after the detail: three entries (guard, admission, handler). The http_route list takes 57
// templates (59 with the two of PR-L2-6), with one 200 row; the rig gives the app a QR store and a synthetic keyring.
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type ApiEnvironment,
  type AppDependencies,
  type AppRateLimit,
  createApp,
  requireCapability,
  requirePrincipal,
  requireVerifiedEmail,
} from "../../apps/api/src/api/app.ts";
import { createAuthProxy } from "../../apps/api/src/api/auth-proxy.ts";
import { AuthFailure } from "../../packages/auth/src/index.ts";
import { createLogger } from "../../packages/observability/src/index.ts";
import { createRecordingAdminEventStore } from "../harness/api/admin-event-rig.ts";
import { createRecordingAnnouncementStore } from "../harness/api/announcement-rig.ts";
import { createRecordingCapabilityDenialStore } from "../harness/api/capability-denial-store.ts";
import { createRecordingEntrySalesStore } from "../harness/api/entry-sales-rig.ts";
import { createRecordingFaqItemStore } from "../harness/api/faq-rig.ts";
import { syntheticOrderCancellation } from "../harness/api/order-cancel-rig.ts";
import {
  createRecordingOwnerOrderStore,
  ORDER_REF,
  orderPath,
  storedConfirmed,
} from "../harness/api/owner-order-detail.ts";
import { createRecordingQrStore, fakeTicket, keyringV1 } from "../harness/api/owner-ticket-qr.ts";
import {
  createRecordingOwnerTicketStore,
  stored,
  TICKET_REF,
  ticketPath,
} from "../harness/api/owner-ticket-read.ts";
import {
  createRecordingPublicContentStore,
  DEFAULT_SPONSOR_IMAGE_ORIGINS,
} from "../harness/api/public-read.ts";
import { createRecordingPurchaseEligibilityStore } from "../harness/api/purchase-eligibility.ts";
import { syntheticPurchaseStart } from "../harness/api/purchase-start-rig.ts";
import { createRecordingRoleAssignmentStore } from "../harness/api/role-assignment-rig.ts";
import { createRecordingProfileStore } from "../harness/api/self-profile.ts";
import { createRecordingSponsorLogoStore } from "../harness/api/sponsor-logo-admin-rig.ts";
import { syntheticCursorKey } from "../harness/pagination.ts";
import { createTestRateLimit, peer, type TestRateLimit } from "../harness/rate-limit/api.ts";

const WEB = "https://web.example.test";
const API = "https://api.example.test";
const GOOD = "e30.e30.c2ln";
const BAD = "e30.e30.YmFk";
const SUBJECT = "00000000-0000-4000-8000-000000000071";
const PROFILE_REF = "00000000-0000-4000-8000-000000000072";
const INCOMING_REQUEST_ID = "00000000-0000-4000-8000-000000000079";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Role = "STAFF" | "ADMINISTRATOR";
interface RigOptions {
  readonly rateLimit?: boolean;
  readonly authProxy?: boolean;
  readonly drain?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly overrides?: Record<string, unknown>;
  /** PR-L1-2d: pass the `purchaseStart` dependency (the Entry purchase route is registered, plan D-7). */
  readonly purchaseStart?: boolean;
  /** PR-L1-2e-3: pass the `orderCancellation` dependency (the order cancel route is registered, plan D-2 (7)). */
  readonly orderCancellation?: boolean;
}
interface Rig {
  readonly app: ReturnType<typeof createApp>;
  readonly trs: TestRateLimit | undefined;
  /** Store calls, verification, directory lookups, handler calls and log events, in time order. */
  readonly order: string[];
  readonly records: Record<string, unknown>[];
  readonly lines: string[];
  readonly state: {
    draining: boolean;
    emailVerified: boolean;
    dbFails: boolean;
    transportCalls: number;
  };
  send(path: string, init?: RequestInit): Promise<Response>;
  reset(): void;
}

function rig(options: RigOptions = {}): Rig {
  const order: string[] = [];
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const state = { draining: false, emailVerified: true, dbFails: false, transportCalls: 0 };
  const trs = options.rateLimit
    ? createTestRateLimit({ overrides: options.overrides ?? {} })
    : undefined;
  if (trs) {
    const evaluate = trs.store.evaluate.bind(trs.store);
    trs.store.evaluate = async (mode, rules, id) => {
      order.push(`store:${mode}`);
      return evaluate(mode, rules, id);
    };
  }
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      lines.push(line);
      records.push(record);
      order.push(
        `log:${String(record.event_name)}${record.error_code ? `:${String(record.error_code)}` : ""}`,
      );
    },
  );
  const proxy = createAuthProxy(
    { baseUrl: "https://neon.example.test/auth", publicAuthOrigin: API, webOrigin: WEB },
    async () => {
      state.transportCalls += 1;
      return Response.json({ ok: true });
    },
  );
  const app = createApp({
    webOrigin: WEB,
    ready: async () => true,
    logger,
    auth: {
      verifier: {
        verify: async (token: string) => {
          order.push("verify");
          if (token.endsWith("YmFk")) throw new AuthFailure("unauthenticated");
          return { subject: SUBJECT };
        },
      },
      store: {
        findByAuthSubject: async () => {
          order.push("db");
          if (state.dbFails) throw new Error("synthetic directory failure");
          return {
            directory: { authSubject: SUBJECT, emailVerified: state.emailVerified },
            profile: { id: "1", publicRef: PROFILE_REF, authSubject: SUBJECT },
            roles: [],
          };
        },
      },
    },
    profiles: createRecordingProfileStore({
      [SUBJECT]: {
        publicRef: PROFILE_REF,
        displayName: null,
        updatedAt: "2026-11-01T00:00:00.000Z",
      },
    }),
    publicContent: createRecordingPublicContentStore(),
    // PR-L1-2b: API-PUR-ELG-001 (a recording stub; no database).
    ...{ purchaseEligibility: createRecordingPurchaseEligibilityStore() },
    // PR-L1-2e-1a: API-ORD-003 (a recording stub of the owner Order read; no database). Spread, so that the file compiles before AppDependencies has it.
    ...{ ownerOrders: createRecordingOwnerOrderStore([storedConfirmed(PROFILE_REF)]) },
    // PR-L1-5b: API-TKT-001 / 002 (a recording stub of the owner Ticket reads; no database).
    ownerTickets: createRecordingOwnerTicketStore([stored({}, PROFILE_REF)]),
    // PR-L1-5c: API-TKT-003 (a recording stub and a synthetic keyring; no database). Spread, so that the file compiles before AppDependencies has it.
    ...{
      ownerTicketQr: {
        store: createRecordingQrStore([
          fakeTicket({ ownerProfileRef: PROFILE_REF, ticketRef: TICKET_REF }),
        ]),
        keyring: keyringV1(),
      },
    },
    // PR-L1-2e-1b: API-ORD-001 signs its cursor with the app's list cursor key (INF-SEC-007). Spread, so that the file compiles before the type is read.
    ...{ listCursorKey: syntheticCursorKey(13, 1) },
    // PR-L2-4a: API-ADM-ROL-001 (a recording stub of the Role Assignment list; no database). Spread, so that the file compiles before AppDependencies has it.
    ...{ roleAssignments: createRecordingRoleAssignmentStore() },
    // PR-L2-6: API-ADM-ENT-SALES-001/002 (a recording store of the Entry Ticket Offering admin; no database). Without it the routes are 503 (plan D-2).
    ...{ entryOfferingsAdmin: createRecordingEntrySalesStore() },
    // PR-L2-5d-1: API-ADM-CNT-017 / 018 (a recording stub of the Sponsor Logo reads; no database). Spread, so that the file compiles before AppDependencies has it.
    ...{ sponsorLogos: createRecordingSponsorLogoStore() },
    // PR-L2-5c-1: API-ADM-CNT-009 / 010 (a recording stub of the Announcement reads; no database). Spread, so that the file compiles before AppDependencies has it.
    ...{ announcementAdmin: createRecordingAnnouncementStore() },
    // PR-L2-5a: API-ADM-CNT-001 / 002 (a recording Event store; no database).
    ...{ events: createRecordingAdminEventStore() },
    // The Capability denial Audit of the admin content guard (SPEC-160 §36.3): without it the guard fails closed (503), so 4m to 4p and the Announcement rows could not reach their 403.
    ...{ capabilityDenials: createRecordingCapabilityDenialStore() },
    // PR-L2-5b-1: API-ADM-CNT-003 / 004 (a recording stub of the FAQ reads; no database). Spread, so that the file compiles before AppDependencies has faqItems.
    ...{ faqItems: createRecordingFaqItemStore() },
    // PR-L1-2d: API-PUR-ENTRY-001 (recording doubles; no database). Spread, so that the file compiles before AppDependencies has it.
    ...(options.purchaseStart ? { purchaseStart: syntheticPurchaseStart() } : {}),
    // PR-L1-2e-3: API-ORD-002 (a recording store and a scripted port; no database). Spread, so that the file compiles before AppDependencies has it.
    ...(options.orderCancellation ? { orderCancellation: syntheticOrderCancellation() } : {}),
    sponsorImageOrigins: DEFAULT_SPONSOR_IMAGE_ORIGINS,
    ...(trs ? { rateLimit: trs.rateLimit } : {}),
    ...(options.authProxy ? { authProxy: proxy } : {}),
    ...(options.drain ? { draining: () => state.draining } : {}),
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
  });
  return {
    app,
    trs,
    order,
    records,
    lines,
    state,
    send: async (path, init) =>
      app.request(path.startsWith("http") ? path : `${API}${path}`, init, peer()),
    reset: () => {
      order.length = 0;
      records.length = 0;
      lines.length = 0;
      if (trs) trs.store.calls.length = 0;
    },
  };
}
const minimalRig = () => rig();
const fullRig = (options: RigOptions = {}) => rig({ rateLimit: true, authProxy: true, ...options });
const bearer = { Authorization: `Bearer ${GOOD}` };
const withOrigin = (headers: Record<string, string> = {}) => ({ ...headers, Origin: WEB });
const completions = (r: Rig) => r.records.filter((x) => x.event_name === "http.request.completed");

/** Header names are lower-case; the list is sorted by name; the random request ID is masked. */
const maskedHeaders = (res: Response): [string, string][] => {
  const entries: [string, string][] = [];
  res.headers.forEach((value, name) => {
    entries.push([name, name === "x-request-id" ? "<uuid>" : value]);
  });
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
};

/** The secure-headers set plus the HSTS value that every response of the API carries. */
const SECURITY_HEADERS: Record<string, string> = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "origin-agent-cluster": "?1",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-dns-prefetch-control": "off",
  "x-download-options": "noopen",
  "x-frame-options": "SAMEORIGIN",
  "x-permitted-cross-domain-policies": "none",
  "x-xss-protection": "0",
};
const expectedHeaders = (extra: Record<string, string>): [string, string][] =>
  Object.entries({ ...SECURITY_HEADERS, ...extra }).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
const CORS_EXPOSE = "X-Request-Id, Retry-After";

const errorBody = (code: string, message: string, requestId: string, retryable: boolean) => ({
  error: { code, message, request_id: requestId, retryable, details: null },
});
const NOT_FOUND_MESSAGE = "Requested resource was not found.";
const GENERIC_MESSAGE = "Request could not be completed.";

interface HeaderCase {
  readonly name: string;
  readonly status: number;
  readonly headers: [string, string][];
  readonly send: () => Promise<Response>;
}
const headerCases = (): HeaderCase[] => {
  const minimal = minimalRig();
  const full = fullRig();
  return [
    {
      name: "1 health live (minimal app)",
      status: 200,
      send: () => minimal.send("/internal/health/live"),
      headers: expectedHeaders({
        "cache-control": "no-store",
        "content-type": "application/json",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "2 principal 200 with the Web origin",
      status: 200,
      send: () => full.send("/api/v1/self/principal", { headers: withOrigin(bearer) }),
      headers: expectedHeaders({
        "access-control-allow-origin": WEB,
        "access-control-expose-headers": CORS_EXPOSE,
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "3 principal 200 without an Origin",
      status: 200,
      send: () => full.send("/api/v1/self/principal", { headers: bearer }),
      headers: expectedHeaders({
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "4 preflight 204",
      status: 204,
      send: () =>
        full.send("/api/v1/self/principal", {
          method: "OPTIONS",
          headers: withOrigin({
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "authorization",
          }),
        }),
      headers: expectedHeaders({
        "access-control-allow-headers":
          "Authorization, Content-Type, Idempotency-Key, X-Request-Id",
        "access-control-allow-methods": "GET, HEAD, POST, PATCH, DELETE",
        "access-control-allow-origin": WEB,
        "access-control-expose-headers": CORS_EXPOSE,
        "cache-control": "no-store",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "5 principal 401 without a token",
      status: 401,
      send: () => full.send("/api/v1/self/principal", { headers: withOrigin() }),
      headers: expectedHeaders({
        "access-control-allow-origin": WEB,
        "access-control-expose-headers": CORS_EXPOSE,
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "6 principal 403 from another origin",
      status: 403,
      send: () =>
        full.send("/api/v1/self/principal", {
          headers: { ...bearer, Origin: "https://evil.example.test" },
        }),
      headers: expectedHeaders({
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      name: "7 unknown path 404",
      status: 404,
      send: () => full.send("/api/v1/missing", { headers: withOrigin() }),
      headers: expectedHeaders({
        "access-control-allow-origin": WEB,
        "access-control-expose-headers": CORS_EXPOSE,
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
        "x-request-id": "<uuid>",
      }),
    },
    {
      // Observed before the split: the auth proxy builds its own Response and the answer carries
      // no X-Request-Id and no Access-Control-Expose-Headers. Pinned as is (behavior-preserving).
      name: "8 auth proxy relay 200",
      status: 200,
      send: () => full.send(`${API}/auth/get-session`, { headers: withOrigin() }),
      headers: expectedHeaders({
        "access-control-allow-credentials": "true",
        "access-control-allow-origin": WEB,
        "cache-control": "no-store",
        "content-type": "application/json",
        vary: "Origin",
      }),
    },
  ];
};

describe("TC-SEC-API-007-001 response headers (SEC-API-006/007, SEC-WEB-007, SEC-ABU-025)", () => {
  it("each representative response keeps its full header set (names and values)", async () => {
    for (const c of headerCases()) {
      const res = await c.send();
      expect(res.status, c.name).toBe(c.status);
      expect(maskedHeaders(res), c.name).toEqual(c.headers);
    }
  });

  it("every response is no-store with HSTS; credentials are allowed only on the auth proxy relay", async () => {
    for (const c of headerCases()) {
      const res = await c.send();
      expect(res.headers.get("Cache-Control"), c.name).toBe("no-store");
      expect(res.headers.get("Strict-Transport-Security"), c.name).toBe(
        "max-age=63072000; includeSubDomains",
      );
      const credentials = res.headers.get("Access-Control-Allow-Credentials");
      if (c.name.startsWith("8 ")) expect(credentials, c.name).toBe("true");
      else expect(credentials, c.name).toBeNull();
    }
  });
});

describe("TC-SEC-API-023-001 X-Request-Id (SEC-API-023, OBS-COR-001, SPEC-110 §17)", () => {
  it("every API response carries a server-generated UUID v4; the relayed auth proxy answer carries none", async () => {
    for (const c of headerCases()) {
      const res = await c.send();
      const id = res.headers.get("X-Request-Id");
      if (c.name.startsWith("8 ")) expect(id, c.name).toBeNull();
      else expect(id, c.name).toMatch(UUID_V4);
    }
    const draining = fullRig({ drain: true });
    draining.state.draining = true;
    expect((await draining.send("/api/v1/self/principal")).headers.get("X-Request-Id")).toMatch(
      UUID_V4,
    );
  });

  it("the value differs per request without an incoming value, and an incoming canonical UUID is adopted (SPEC-110 §17)", async () => {
    const r = fullRig();
    const first = await r.send("/api/v1/self/principal", { headers: bearer });
    const second = await r.send("/api/v1/self/principal", { headers: bearer });
    expect(first.headers.get("X-Request-Id")).not.toBe(second.headers.get("X-Request-Id"));
    const withIncoming = await r.send("/api/v1/self/principal", {
      headers: { ...bearer, "X-Request-Id": INCOMING_REQUEST_ID },
    });
    expect(withIncoming.headers.get("X-Request-Id")).toBe(INCOMING_REQUEST_ID);
  });

  it("the header equals the error request_id, the meta request_id and every log record of the request", async () => {
    const success = fullRig();
    const ok = await success.send("/api/v1/self/principal", { headers: bearer });
    const okId = ok.headers.get("X-Request-Id");
    expect(((await ok.json()) as { meta: { request_id: string } }).meta.request_id).toBe(okId);
    expect(success.order.filter((x) => x.startsWith("log:"))).toEqual([
      "log:auth.verification.completed",
      "log:auth.email_verified_resolution.completed",
      "log:auth.business_profile_resolution.completed",
      "log:authorization.role_resolution.completed",
      "log:http.request.completed",
    ]);
    expect(success.records).toHaveLength(5);
    for (const record of success.records) expect(record.request_id).toBe(okId);

    const failures: [string, string, RequestInit, number][] = [
      ["401", "/api/v1/self/principal", { headers: withOrigin() }, 401],
      [
        "403",
        "/api/v1/self/principal",
        { headers: { ...bearer, Origin: "https://evil.example.test" } },
        403,
      ],
      ["404", "/api/v1/missing", {}, 404],
    ];
    for (const [name, path, init, status] of failures) {
      const r = fullRig();
      const res = await r.send(path, init);
      expect(res.status, name).toBe(status);
      const id = res.headers.get("X-Request-Id");
      expect(((await res.json()) as { error: { request_id: string } }).error.request_id, name).toBe(
        id,
      );
      expect(r.records.length, name).toBeGreaterThan(0);
      for (const record of r.records) expect(record.request_id, name).toBe(id);
    }
  });
});

describe("TC-INF-RWY-005-001 draining answers 503 first (INF-RWY-005, SEC-ABU-001, SPEC-110 §21)", () => {
  const DRAIN_HEADERS = expectedHeaders({
    "cache-control": "no-store",
    "content-type": "application/json",
    "x-request-id": "<uuid>",
  });
  const cases: [string, string, RequestInit, string][] = [
    ["1 principal", "/api/v1/self/principal", { headers: withOrigin(bearer) }, "GET"],
    [
      "2 auth proxy",
      `${API}/auth/sign-in/email`,
      {
        method: "POST",
        headers: withOrigin({ "content-type": "application/json" }),
        body: JSON.stringify({}),
      },
      "POST",
    ],
    ["3 unknown path", "/api/v1/missing", {}, "GET"],
    ["4 method not allowed", "/internal/health/live", { method: "PUT" }, "PUT"],
    ["5 health ready", "/internal/health/ready", {}, "GET"],
  ];

  it("API, auth proxy, unknown, 405 and health paths answer 503 TEMPORARY_UNAVAILABLE before any dependency is called", async () => {
    const r = fullRig({ drain: true });
    r.state.draining = true;
    for (const [name, path, init, method] of cases) {
      r.reset();
      const res = await r.send(path, init);
      const id = res.headers.get("X-Request-Id") ?? "";
      expect(id, name).toMatch(UUID_V4);
      expect(res.status, name).toBe(503);
      expect(await res.json(), name).toEqual(
        errorBody("TEMPORARY_UNAVAILABLE", GENERIC_MESSAGE, id, true),
      );
      expect(maskedHeaders(res), name).toEqual(DRAIN_HEADERS);
      expect(res.headers.get("Access-Control-Allow-Origin"), name).toBeNull();
      expect(res.headers.get("Allow"), name).toBeNull();
      // Only the completion log is observed: no store call, no verification, no directory lookup.
      expect(r.order, name).toEqual(["log:http.request.completed"]);
      expect(r.state.transportCalls, name).toBe(0);
      const logs = completions(r);
      expect(logs, name).toHaveLength(1);
      expect(logs[0], name).toMatchObject({
        level: "ERROR",
        result: "FAILED",
        request_id: id,
        http_method: method,
        http_route: "/",
        http_status: 503,
      });
    }
  });

  it("the host check answers 400 before the drain check, and clearing the flag restores service", async () => {
    const hosted = fullRig({ drain: true, allowedHosts: ["api.example.test"] });
    hosted.state.draining = true;
    const res = await hosted.send("https://evil.example.test/api/v1/self/principal", {
      headers: withOrigin(bearer),
    });
    const id = res.headers.get("X-Request-Id") ?? "";
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(errorBody("MALFORMED_REQUEST", GENERIC_MESSAGE, id, false));
    expect(
      completions(hosted).map((x) => [x.http_status, x.http_route, x.level, x.result]),
    ).toEqual([[400, "/", "INFO", "REJECTED"]]);

    const r = fullRig({ drain: true });
    r.state.draining = true;
    expect((await r.send("/internal/health/ready")).status).toBe(503);
    r.state.draining = false;
    expect((await r.send("/api/v1/self/principal", { headers: withOrigin(bearer) })).status).toBe(
      200,
    );
    expect((await r.send("/internal/health/ready")).status).toBe(200);
  });
});

describe("TC-SEC-API-022-001 unknown paths and namespace roots (SEC-API-022, SPEC-110 §14/§21)", () => {
  const PATHS = [
    "/",
    "/api",
    "/api/v1",
    "/api/v1/public",
    "/api/v1/public/",
    "/api/v1/public/events",
    "/api/v1/self",
    "/api/v1/staff",
    "/api/v1/staff/checkins",
    "/api/v1/admin",
    "/api/v1/admin/orders",
    "/api/v1/webhooks/stripe",
    "/api/v2/self/principal",
    "/internal/health",
    "/auth",
  ];
  for (const [label, make, storeCalls] of [
    ["minimal app", minimalRig, [] as string[]],
    ["full app", fullRig, ["admit:20/10000,120/60000"]],
  ] as const) {
    it(`${label}: every path without an Operation is a 404 RESOURCE_NOT_FOUND without Allow`, async () => {
      const r = make();
      for (const path of PATHS) {
        r.reset();
        const res = await r.send(path);
        const id = res.headers.get("X-Request-Id") ?? "";
        expect(res.status, path).toBe(404);
        expect(await res.json(), path).toEqual(
          errorBody("RESOURCE_NOT_FOUND", NOT_FOUND_MESSAGE, id, false),
        );
        expect(res.headers.get("Allow"), path).toBeNull();
        expect(res.headers.get("Cache-Control"), path).toBe("no-store");
        // The unmatched request is evaluated once (Stage 1, public_read per-IP) in the full app.
        expect(
          (r.trs?.store.calls ?? []).map(
            (call) => `${call.mode}:${call.rules.map((x) => `${x.limit}/${x.windowMs}`).join(",")}`,
          ),
          path,
        ).toEqual(storeCalls);
        expect(
          completions(r).map((x) => [x.http_status, x.http_route]),
          path,
        ).toEqual([[404, "/"]]);
      }
    });
  }

  it("a POST to the webhook path, which has no Operation, is 404 with no Origin and with the Web origin, and 403 with a different Origin", async () => {
    const r = fullRig();
    const noOrigin = await r.send("/api/v1/webhooks/stripe", { method: "POST" });
    expect(noOrigin.status).toBe(404);
    expect(await noOrigin.json()).toEqual(
      errorBody(
        "RESOURCE_NOT_FOUND",
        NOT_FOUND_MESSAGE,
        noOrigin.headers.get("X-Request-Id") ?? "",
        false,
      ),
    );
    expect(noOrigin.headers.get("Allow")).toBeNull();
    const refused = await r.send("/api/v1/webhooks/stripe", {
      method: "POST",
      headers: { Origin: "https://evil.example.test" },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(
      errorBody(
        "AUTHORIZATION_DENIED",
        GENERIC_MESSAGE,
        refused.headers.get("X-Request-Id") ?? "",
        false,
      ),
    );
    expect(refused.headers.get("Allow")).toBeNull();
    const withWeb = await r.send("/api/v1/webhooks/stripe", {
      method: "POST",
      headers: { Origin: WEB },
    });
    expect(withWeb.status).toBe(404);
    expect(await withWeb.json()).toEqual(
      errorBody(
        "RESOURCE_NOT_FOUND",
        NOT_FOUND_MESSAGE,
        withWeb.headers.get("X-Request-Id") ?? "",
        false,
      ),
    );
    expect(withWeb.headers.get("Allow")).toBeNull();
  });
});

describe("TC-TST-OBS-001-001 completion log and http_route (TST-OBS-001, SPEC-160 §15, OBS-LOG-006)", () => {
  const AUTH_ROUTES: [string, string][] = [
    ["GET", "get-session"],
    ["GET", "token"],
    ["GET", "verify-email"],
    ["GET", "magic-link/verify"],
    ["POST", "sign-up/email"],
    ["POST", "sign-in/email"],
    ["POST", "sign-in/social"],
    ["POST", "sign-in/email-otp"],
    ["POST", "sign-in/magic-link"],
    ["POST", "sign-out"],
    ["POST", "send-verification-email"],
    ["POST", "request-password-reset"],
    ["POST", "reset-password"],
    ["POST", "email-otp/send-verification-otp"],
    ["POST", "email-otp/verify-email"],
  ];
  /** The 59 values http_route may take (36 before PR-GK-5, UCR-110-029; 40 before PR-L2-5d-1; 42 before PR-L2-5c-1; 44 before PR-L2-5a; 45 before PR-L2-5b-1, the two FAQ reads; 47 before PR-L2-5c-3; 50 before PR-L2-5b-3; 53 before PR-L2-5d-3, API-ADM-CNT-021; 54 before PR-L1-5b adds the two owner Entry Ticket templates, API-TKT-001 / 002, UCR-110-034; 56 before PR-L1-5c, API-TKT-003, UCR-110-035; 57 before PR-L2-6); anything else is logged as "/". */
  const ALLOWED_ROUTES = [
    "/internal/health/live",
    "/internal/health/ready",
    "/api/v1/public/event",
    "/api/v1/public/faqs",
    "/api/v1/public/announcements",
    "/api/v1/public/announcements/:announcement_ref",
    "/api/v1/public/entry-offerings",
    "/api/v1/public/sponsor-logos",
    "/api/v1/public/goods",
    "/api/v1/public/goods/:goods_ref",
    // 仕様による変更（UCR-110-029）: the four Karaoke public read templates (PR-GK-5).
    "/api/v1/public/karaoke/sales",
    "/api/v1/public/karaoke/days/:date/buckets",
    "/api/v1/public/karaoke/days/:date/slots",
    "/api/v1/public/karaoke/slots/:slot_ref",
    "/api/v1/self/principal",
    "/api/v1/self/profile",
    "/api/v1/self/profile/provision",
    "/api/v1/self/purchases/eligibility",
    "/api/v1/self/purchases/entry",
    "/api/v1/self/purchases/cart",
    "/api/v1/self/orders",
    "/api/v1/self/orders/:order_ref",
    "/api/v1/self/orders/:order_ref/cancel",
    // 仕様による変更（PR-L1-5b、UCR-110-034）: API-TKT-001 / 002.
    "/api/v1/self/entry-tickets",
    "/api/v1/self/entry-tickets/:ticket_ref",
    // 仕様による変更（PR-L1-5c、UCR-110-035）: API-TKT-003.
    "/api/v1/self/entry-tickets/:ticket_ref/qr",
    "/api/v1/admin/entry-offerings",
    "/api/v1/admin/entry-offerings/:offering_ref",
    "/api/v1/admin/sponsor-logos",
    "/api/v1/admin/sponsor-logos/:logo_ref",
    // PR-L2-5d-3: API-ADM-CNT-021.
    "/api/v1/admin/sponsor-logos/:logo_ref/publication",
    "/api/v1/admin/announcements",
    "/api/v1/admin/announcements/:announcement_ref",
    // PR-L2-5c-3: API-ADM-CNT-013 / 014 / 016.
    "/api/v1/admin/announcements/:announcement_ref/publish",
    "/api/v1/admin/announcements/:announcement_ref/archive",
    "/api/v1/admin/announcements/:announcement_ref/restore-draft",
    "/api/v1/admin/role-assignments",
    "/api/v1/admin/role-assignments/:role_assignment_ref/deactivate",
    // PR-L2-5a (SPEC-110 §46, UCR-110-030): API-ADM-CNT-001 / 002 share one template.
    "/api/v1/admin/event",
    // PR-L2-5b-1: API-ADM-CNT-003 / 004.
    "/api/v1/admin/faqs",
    "/api/v1/admin/faqs/:faq_ref",
    // PR-L2-5b-3: API-ADM-CNT-007 / 008 / 015.
    "/api/v1/admin/faqs/:faq_ref/publish",
    "/api/v1/admin/faqs/:faq_ref/archive",
    "/api/v1/admin/faqs/:faq_ref/restore-draft",
    "/auth/get-session",
    "/auth/token",
    "/auth/verify-email",
    "/auth/magic-link/verify",
    "/auth/sign-up/email",
    "/auth/sign-in/email",
    "/auth/sign-in/social",
    "/auth/sign-in/email-otp",
    "/auth/sign-in/magic-link",
    "/auth/sign-out",
    "/auth/send-verification-email",
    "/auth/request-password-reset",
    "/auth/reset-password",
    "/auth/email-otp/send-verification-otp",
    "/auth/email-otp/verify-email",
  ];
  const authRequest = (method: string): RequestInit =>
    method === "POST"
      ? { method, headers: withOrigin({ "content-type": "application/json" }), body: "{}" }
      : { method, headers: withOrigin() };

  interface Row {
    readonly name: string;
    readonly rig: Rig;
    readonly path: string;
    readonly init: RequestInit;
    readonly method: string;
    readonly route: string;
    readonly status: number;
    readonly level: "INFO" | "ERROR";
    readonly result: "SUCCESS" | "REJECTED" | "FAILED";
  }
  const rows = (): Row[] => {
    const full = fullRig();
    // admin_mutation allows a burst of 10 per subject (SEC-ABU-021). Rows 4p, 4u to 4ab and 4y (PR-L2-5d-3) already send
    // nine such requests from the same Principal to `full`, so the three FAQ command rows use a rig of their own and stay a 403.
    const faqCommands = fullRig();
    const make = (
      name: string,
      path: string,
      init: RequestInit,
      method: string,
      route: string,
      status: number,
      r: Rig = full,
    ): Row => ({
      name,
      rig: r,
      path,
      init,
      method,
      route,
      status,
      level: status >= 500 ? "ERROR" : "INFO",
      result: status < 400 ? "SUCCESS" : status >= 500 ? "FAILED" : "REJECTED",
    });
    return [
      make("1 health live", "/internal/health/live", {}, "GET", "/internal/health/live", 200),
      make("2 health ready", "/internal/health/ready", {}, "GET", "/internal/health/ready", 200),
      make(
        "3 principal 200",
        "/api/v1/self/principal",
        { headers: bearer },
        "GET",
        "/api/v1/self/principal",
        200,
      ),
      make("4 principal 401", "/api/v1/self/principal", {}, "GET", "/api/v1/self/principal", 401),
      ...(
        [
          ["API-PUB-001", "/api/v1/public/event", "/api/v1/public/event"],
          ["API-PUB-002", "/api/v1/public/faqs", "/api/v1/public/faqs"],
          ["API-PUB-003", "/api/v1/public/announcements", "/api/v1/public/announcements"],
          [
            "API-PUB-004",
            "/api/v1/public/announcements/00000000-0000-4000-8000-0000000000a1",
            "/api/v1/public/announcements/:announcement_ref",
          ],
          ["API-PUB-005", "/api/v1/public/entry-offerings", "/api/v1/public/entry-offerings"],
          ["API-PUB-012", "/api/v1/public/sponsor-logos", "/api/v1/public/sponsor-logos"],
          ["API-PUB-010", "/api/v1/public/goods", "/api/v1/public/goods"],
          [
            "API-PUB-011",
            "/api/v1/public/goods/00000000-0000-4000-8000-000000000061",
            "/api/v1/public/goods/:goods_ref",
          ],
          // 仕様による変更（UCR-110-029）: API-PUB-006..009 (PR-GK-5).
          ["API-PUB-006", "/api/v1/public/karaoke/sales", "/api/v1/public/karaoke/sales"],
          [
            "API-PUB-007",
            "/api/v1/public/karaoke/days/2030-06-15/buckets",
            "/api/v1/public/karaoke/days/:date/buckets",
          ],
          [
            "API-PUB-008",
            "/api/v1/public/karaoke/days/2030-06-15/slots",
            "/api/v1/public/karaoke/days/:date/slots",
          ],
          [
            "API-PUB-009",
            "/api/v1/public/karaoke/slots/00000000-0000-4000-8000-000000000051",
            "/api/v1/public/karaoke/slots/:slot_ref",
          ],
        ] as const
      ).map(([id, path, route]) => make(`public ${id} 200`, path, {}, "GET", route, 200)),
      make(
        "4b profile 200",
        "/api/v1/self/profile",
        { headers: bearer },
        "GET",
        "/api/v1/self/profile",
        200,
      ),
      make(
        "4c profile patch 200",
        "/api/v1/self/profile",
        {
          method: "PATCH",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: '{"display_name":"synthetic name"}',
        },
        "PATCH",
        "/api/v1/self/profile",
        200,
      ),
      make(
        "4d profile provision 200",
        "/api/v1/self/profile/provision",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/self/profile/provision",
        200,
      ),
      make(
        "4e purchase eligibility 200",
        "/api/v1/self/purchases/eligibility",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: JSON.stringify({
            items: [
              {
                kind: "ENTRY",
                target_ref: "00000000-0000-4000-8000-000000000011",
                requested_quantity: 1,
              },
            ],
          }),
        },
        "POST",
        "/api/v1/self/purchases/eligibility",
        200,
      ),
      make(
        "4f purchase start 201",
        "/api/v1/self/purchases/entry",
        {
          method: "POST",
          headers: withOrigin({
            ...bearer,
            "content-type": "application/json",
            "idempotency-key": "synthetic-key-0000000001",
          }),
          body: JSON.stringify({
            offering_ref: "00000000-0000-4000-8000-000000000011",
            quantity: 1,
          }),
        },
        "POST",
        "/api/v1/self/purchases/entry",
        201,
        fullRig({ purchaseStart: true }),
      ),
      make(
        "4g cart purchase start 201",
        "/api/v1/self/purchases/cart",
        {
          method: "POST",
          headers: withOrigin({
            ...bearer,
            "content-type": "application/json",
            "idempotency-key": "synthetic-key-0000000001",
          }),
          body: JSON.stringify({
            items: [
              { kind: "ENTRY", offering_ref: "00000000-0000-4000-8000-000000000011", quantity: 1 },
            ],
          }),
        },
        "POST",
        "/api/v1/self/purchases/cart",
        201,
        fullRig({ purchaseStart: true }),
      ),
      make(
        "4g2 order cancel 200",
        `${orderPath(ORDER_REF)}/cancel`,
        {
          method: "POST",
          headers: withOrigin({
            ...bearer,
            "content-type": "application/json",
            "idempotency-key": "synthetic-key-0000000001",
          }),
          body: "{}",
        },
        "POST",
        "/api/v1/self/orders/:order_ref/cancel",
        200,
        fullRig({ orderCancellation: true }),
      ),
      make(
        "4h order detail 200",
        orderPath(ORDER_REF),
        { headers: bearer },
        "GET",
        "/api/v1/self/orders/:order_ref",
        200,
      ),
      make(
        "4i order list 200",
        "/api/v1/self/orders",
        { headers: bearer },
        "GET",
        "/api/v1/self/orders",
        200,
      ),
      make(
        "4i-2 entry ticket list 200",
        "/api/v1/self/entry-tickets",
        { headers: bearer },
        "GET",
        "/api/v1/self/entry-tickets",
        200,
      ),
      make(
        "4i-3 entry ticket detail 200",
        ticketPath(TICKET_REF),
        { headers: bearer },
        "GET",
        "/api/v1/self/entry-tickets/:ticket_ref",
        200,
      ),
      make(
        "4i-4 entry ticket QR 200",
        `${ticketPath(TICKET_REF)}/qr`,
        { headers: bearer },
        "GET",
        "/api/v1/self/entry-tickets/:ticket_ref/qr",
        200,
      ),
      make(
        "4j admin role assignment list 403 (a verified Principal with no Role)",
        "/api/v1/admin/role-assignments",
        { headers: bearer },
        "GET",
        "/api/v1/admin/role-assignments",
        403,
      ),
      make(
        "4k admin role assignment deactivation 403 (a verified Principal with no Role)",
        "/api/v1/admin/role-assignments/00000000-0000-4000-8000-0000000007f1/deactivate",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/role-assignments/:role_assignment_ref/deactivate",
        403,
      ),
      make(
        "4l admin role assignment grant 403 (a verified Principal with no Role; the path template is the list's)",
        "/api/v1/admin/role-assignments",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/role-assignments",
        403,
      ),
      make(
        "4s admin entry offering list 403 (PR-L2-6, API-ADM-ENT-SALES-001; a verified Principal with no Role)",
        "/api/v1/admin/entry-offerings",
        { headers: bearer },
        "GET",
        "/api/v1/admin/entry-offerings",
        403,
      ),
      make(
        "4t admin entry offering detail 403 (PR-L2-6, API-ADM-ENT-SALES-002; the template names offering_ref)",
        "/api/v1/admin/entry-offerings/00000000-0000-4000-8000-0000000007f2",
        { headers: bearer },
        "GET",
        "/api/v1/admin/entry-offerings/:offering_ref",
        403,
      ),
      make(
        "4m admin sponsor logo list 403 (a verified Principal with no Role)",
        "/api/v1/admin/sponsor-logos",
        { headers: bearer },
        "GET",
        "/api/v1/admin/sponsor-logos",
        403,
      ),
      make(
        "4n admin sponsor logo detail 403 (a verified Principal with no Role)",
        "/api/v1/admin/sponsor-logos/00000000-0000-4000-8000-000000000a01",
        { headers: bearer },
        "GET",
        "/api/v1/admin/sponsor-logos/:logo_ref",
        403,
      ),
      make(
        "4y admin sponsor logo publication 403 (a verified Principal with no Role)",
        "/api/v1/admin/sponsor-logos/00000000-0000-4000-8000-000000000a01/publication",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/sponsor-logos/:logo_ref/publication",
        403,
      ),
      make(
        "admin announcement list 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements",
        { headers: bearer },
        "GET",
        "/api/v1/admin/announcements",
        403,
      ),
      make(
        "admin announcement detail 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements/00000000-0000-4000-8000-000000000c01",
        { headers: bearer },
        "GET",
        "/api/v1/admin/announcements/:announcement_ref",
        403,
      ),
      make(
        "4o admin event read 403 (a verified Principal with no Role)",
        "/api/v1/admin/event",
        { headers: bearer },
        "GET",
        "/api/v1/admin/event",
        403,
      ),
      make(
        "4p admin event update 403 (a verified Principal with no Role)",
        "/api/v1/admin/event",
        {
          method: "PATCH",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "PATCH",
        "/api/v1/admin/event",
        403,
      ),
      make(
        "4q admin faq list 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs",
        { headers: bearer },
        "GET",
        "/api/v1/admin/faqs",
        403,
      ),
      make(
        "4r admin faq detail 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs/00000000-0000-4000-8000-000000000a01",
        { headers: bearer },
        "GET",
        "/api/v1/admin/faqs/:faq_ref",
        403,
      ),
      make(
        "4u admin announcement create 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/announcements",
        403,
      ),
      make(
        "4v admin announcement update 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements/00000000-0000-4000-8000-000000000c01",
        {
          method: "PATCH",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "PATCH",
        "/api/v1/admin/announcements/:announcement_ref",
        403,
      ),
      make(
        "4w admin announcement publish 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements/00000000-0000-4000-8000-000000000c01/publish",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/announcements/:announcement_ref/publish",
        403,
      ),
      make(
        "4x admin announcement archive 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements/00000000-0000-4000-8000-000000000c01/archive",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/announcements/:announcement_ref/archive",
        403,
      ),
      make(
        "4z admin announcement restore-draft 403 (a verified Principal with no Role)",
        "/api/v1/admin/announcements/00000000-0000-4000-8000-000000000c01/restore-draft",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/announcements/:announcement_ref/restore-draft",
        403,
      ),
      make(
        "4aa admin faq create 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/faqs",
        403,
      ),
      make(
        "4ab admin faq update 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs/00000000-0000-4000-8000-000000000a01",
        {
          method: "PATCH",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "PATCH",
        "/api/v1/admin/faqs/:faq_ref",
        403,
      ),
      make(
        "4ac admin faq publish 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs/00000000-0000-4000-8000-000000000a01/publish",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/faqs/:faq_ref/publish",
        403,
        faqCommands,
      ),
      make(
        "4ad admin faq archive 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs/00000000-0000-4000-8000-000000000a01/archive",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/faqs/:faq_ref/archive",
        403,
        faqCommands,
      ),
      make(
        "4ae admin faq restore-draft 403 (a verified Principal with no Role)",
        "/api/v1/admin/faqs/00000000-0000-4000-8000-000000000a01/restore-draft",
        {
          method: "POST",
          headers: withOrigin({ ...bearer, "content-type": "application/json" }),
          body: "{}",
        },
        "POST",
        "/api/v1/admin/faqs/:faq_ref/restore-draft",
        403,
        faqCommands,
      ),
      ...AUTH_ROUTES.map(([method, path]) =>
        make(
          `auth ${method} ${path}`,
          `${API}/auth/${path}`,
          authRequest(method),
          method,
          `/auth/${path}`,
          // A body of `{}` is refused by the proxy for the social sign-in only (recorded value).
          path === "sign-in/social" ? 400 : 200,
        ),
      ),
      make("20 unknown path 404", "/api/v1/missing", {}, "GET", "/", 404),
      make("21 405", "/internal/health/live", { method: "PUT" }, "PUT", "/", 405),
      make(
        "23 principal on an app without a rate limit (Stage 1 fails closed)",
        "/api/v1/self/principal",
        { headers: bearer },
        "GET",
        "/",
        503,
        minimalRig(),
      ),
    ];
  };

  it("each request emits exactly one completion record, last, with the recorded route, method, status, level and result", async () => {
    const seenRoutes = new Set<string>();
    for (const row of rows()) {
      row.rig.reset();
      const res = await row.rig.send(row.path, row.init);
      expect(res.status, row.name).toBe(row.status);
      const logs = completions(row.rig);
      expect(logs, row.name).toHaveLength(1);
      expect(row.rig.records.at(-1), row.name).toBe(logs[0]);
      expect(logs[0], row.name).toMatchObject({
        http_route: row.route,
        http_method: row.method,
        http_status: row.status,
        level: row.level,
        result: row.result,
        is_retry: false,
      });
      if (row.route !== "/") seenRoutes.add(row.route);
    }
    expect([...seenRoutes].sort()).toEqual([...ALLOWED_ROUTES].sort());
    // 仕様による変更（UCR-110-029、UCR-110-030、SPEC-110 §46、§47.1、§48.1）: 36 + the four Karaoke public read templates; PR-L2-5d-1 adds the two Sponsor Logo
    // admin reads, PR-L2-5c-1 the two Announcement admin reads, (UCR-110-030) PR-L2-5a the admin Event template and PR-L2-5b-1 the
    // two FAQ admin reads. PR-L2-5c-3 adds the three Announcement command templates and PR-L2-5b-3 the three FAQ command
    // templates, and PR-L2-5d-3 the Sponsor Logo publication template (API-ADM-CNT-021). PR-L1-5b adds the two owner Entry Ticket
    // templates (API-TKT-001 / 002、UCR-110-034). PR-L1-5c adds the QR template (API-TKT-003、UCR-110-035), and PR-L2-6 the two
    // Entry Offering admin templates.
    expect(ALLOWED_ROUTES).toHaveLength(59);
  });

  it("a route added after createApp is not in the registry and is logged as '/'", async () => {
    const r = fullRig();
    r.app.get("/api/v1/test/:ref", (c) => c.json({ ok: true }));
    const res = await r.send("/api/v1/test/synthetic", { headers: bearer });
    expect(res.status).toBe(200);
    expect(completions(r).map((x) => [x.http_route, x.level, x.result])).toEqual([
      ["/", "INFO", "SUCCESS"],
    ]);
  });

  it("the record keys are fixed and the log never carries a token, a query or a URL", async () => {
    const r = fullRig();
    await r.send("/internal/health/live");
    expect(Object.keys(completions(r)[0] ?? {}).sort()).toEqual([
      "actor_type",
      "duration_ms",
      "environment",
      "event_name",
      "http_method",
      "http_route",
      "http_status",
      "is_retry",
      "level",
      "request_id",
      "result",
      "schema_version",
      "service",
      "timestamp",
    ]);
    expect(completions(r)[0]).not.toHaveProperty("operation_id");

    r.reset();
    await r.send("/api/v1/self/principal?probe=1", { headers: bearer });
    const principal = completions(r)[0] ?? {};
    expect(Object.keys(principal).sort()).toEqual([
      "actor_ref",
      "actor_type",
      "duration_ms",
      "environment",
      "event_name",
      "http_method",
      "http_route",
      "http_status",
      "is_retry",
      "level",
      "operation_execution_id",
      "operation_id",
      "request_id",
      "result",
      "schema_version",
      "service",
      "timestamp",
    ]);
    expect(principal).toMatchObject({
      operation_id: "API-AUTH-001",
      actor_type: "AUTHENTICATED_USER",
      actor_ref: PROFILE_REF,
      http_route: "/api/v1/self/principal",
    });
    expect(principal.operation_execution_id).toMatch(UUID_V4);
    expect(principal.request_id).toMatch(UUID_V4);
    expect(typeof principal.duration_ms).toBe("number");
    const text = r.lines.join("\n");
    expect(text).not.toContain(GOOD);
    expect(text).not.toContain("?");
    expect(text).not.toContain("https://");
  });

  it("the unauthenticated request keeps the Operation and a GUEST actor", async () => {
    const r = fullRig();
    await r.send("/api/v1/self/principal");
    const record = completions(r)[0] ?? {};
    expect(record).toMatchObject({
      operation_id: "API-AUTH-001",
      actor_type: "GUEST",
      http_status: 401,
      level: "INFO",
      result: "REJECTED",
    });
    expect(record).not.toHaveProperty("actor_ref");
  });
});

describe("TC-SEC-ABU-017-001 authentication pipeline order (SEC-ABU-017, SPEC-110 §24/§24.1, OBS-AUTH-001)", () => {
  const SELF_READ_BURST_1 = {
    self_read: {
      burst_limit: 1,
      sustained_limit: 120,
      additional: { "self_read.ip": { limit: 240, window_seconds: 60 } },
    },
  };
  const get = (r: Rig, headers: Record<string, string> = bearer) =>
    r.send("/api/v1/self/principal", { headers });
  /** A harness-only route: Principal, email and Capability checks without the Stage 2 hooks. */
  const capabilityRoute = (r: Rig, roles: Role[]) =>
    r.app.get(
      "/api/v1/test/cap",
      requirePrincipal(
        {
          verify: async () => {
            r.order.push("verify");
            return { subject: SUBJECT };
          },
        },
        {
          findByAuthSubject: async () => {
            r.order.push("db");
            return {
              directory: { authSubject: SUBJECT, emailVerified: true },
              profile: { id: "1", publicRef: PROFILE_REF, authSubject: SUBJECT },
              roles,
            };
          },
        },
      ),
      requireVerifiedEmail(),
      requireCapability("entry_checkin.execute"),
      (c) => {
        r.order.push("handler");
        return c.json({ ok: true });
      },
    );

  it("success: Stage 1, verification, Stage 2, directory, email before the Business Profile, completion", async () => {
    const r = fullRig();
    expect((await get(r)).status).toBe(200);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "store:admit",
      "db",
      "log:auth.email_verified_resolution.completed",
      "log:auth.business_profile_resolution.completed",
      "log:authorization.role_resolution.completed",
      "log:http.request.completed",
    ]);
  });

  it("no token: rejected before verification and the directory", async () => {
    const r = fullRig();
    expect((await get(r, {})).status).toBe(401);
    expect(r.order).toEqual([
      "store:admit",
      "log:auth.verification.completed:AUTHENTICATION_REQUIRED",
      "log:security.fail_closed.triggered:AUTHENTICATION_REQUIRED",
      "log:http.request.completed",
    ]);
  });

  it("failed verification: no Stage 2 and no directory lookup", async () => {
    const r = fullRig();
    expect((await get(r, { Authorization: `Bearer ${BAD}` })).status).toBe(401);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed:AUTHENTICATION_REQUIRED",
      "log:security.fail_closed.triggered:AUTHENTICATION_REQUIRED",
      "log:http.request.completed",
    ]);
  });

  it("Stage 2 rejection (429): the directory is not reached", async () => {
    const r = fullRig({ overrides: SELF_READ_BURST_1 });
    expect((await get(r)).status).toBe(200);
    r.reset();
    const res = await get(r);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toMatch(/^[1-9]\d*$/);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "store:admit",
      "log:ratelimit.decision.completed:RATE_LIMIT_EXCEEDED",
      "log:http.request.completed",
    ]);
  });

  it("directory failure (503): the unavailable event precedes the fail-closed event", async () => {
    const r = fullRig();
    r.state.dbFails = true;
    expect((await get(r)).status).toBe(503);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "store:admit",
      "db",
      "log:auth.business_profile_resolution.completed:ROLE_RESOLUTION_UNAVAILABLE",
      "log:security.fail_closed.triggered:DATABASE_TEMPORARY_FAILURE",
      "log:http.request.completed",
    ]);
  });

  it("unverified email (403): the email refusal comes before any Business Profile or Role event (SPEC-110 §24.1)", async () => {
    const r = fullRig();
    r.state.emailVerified = false;
    expect((await get(r)).status).toBe(403);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "store:admit",
      "db",
      "log:auth.email_verified_resolution.completed:EMAIL_VERIFICATION_REQUIRED",
      "log:security.fail_closed.triggered:EMAIL_VERIFICATION_REQUIRED",
      "log:http.request.completed",
    ]);
  });

  it("capability denied (403): the handler is not called", async () => {
    const r = fullRig();
    capabilityRoute(r, []);
    const res = await r.send("/api/v1/test/cap", { headers: bearer });
    expect(res.status).toBe(403);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "db",
      "log:auth.email_verified_resolution.completed",
      "log:auth.business_profile_resolution.completed",
      "log:authorization.role_resolution.completed",
      "log:authorization.decision.completed:CAPABILITY_DENIED",
      "log:security.fail_closed.triggered:AUTHORIZATION_DENIED",
      "log:http.request.completed",
    ]);
  });

  it("capability granted (200): decision, handler, then the completion log", async () => {
    const r = fullRig();
    capabilityRoute(r, ["STAFF"]);
    const res = await r.send("/api/v1/test/cap", { headers: bearer });
    expect(res.status).toBe(200);
    expect(r.order).toEqual([
      "store:admit",
      "verify",
      "log:auth.verification.completed",
      "db",
      "log:auth.email_verified_resolution.completed",
      "log:auth.business_profile_resolution.completed",
      "log:authorization.role_resolution.completed",
      "log:authorization.decision.completed",
      "handler",
      "log:http.request.completed",
    ]);
  });
});

describe("TC-DEV-API-002-002 route table and public surface of app.ts (DEV-API-002, DEV-RLM-005, SPEC-110 §14/§15)", () => {
  const ROL_PATH = "/api/v1/admin/role-assignments";
  const DEACTIVATE_PATH = "/api/v1/admin/role-assignments/:role_assignment_ref/deactivate";
  const SALES_LIST_PATH = "/api/v1/admin/entry-offerings";
  const SALES_DETAIL_PATH = "/api/v1/admin/entry-offerings/:offering_ref";
  // PR-L2-6: API-ADM-ENT-SALES-001 (guard, query validator, handler), 002 (guard, param validator, handler) and 003 (guard, body
  // validator, param validator, admission, handler), mounted before the Role Assignment builder (rpc.ts mount order).
  const SALES_ENTRIES = [
    ...[1, 2, 3].map(() => ["GET", SALES_LIST_PATH]),
    ...[1, 2, 3].map(() => ["GET", SALES_DETAIL_PATH]),
    ...[1, 2, 3, 4, 5].map(() => ["PATCH", SALES_DETAIL_PATH]),
  ];
  const ROL_ENTRIES = [
    ...[1, 2, 3].map(() => ["GET", ROL_PATH]),
    ...[1, 2, 3, 4].map(() => ["POST", ROL_PATH]),
    ...[1, 2, 3, 4, 5].map(() => ["POST", DEACTIVATE_PATH]),
  ];
  const isAdminPath = (path: string | undefined) => (path ?? "").startsWith("/api/v1/admin");
  // Only the Role Assignment routes are asserted here (API-ADM-ROL-*); the admin routes of other resources are the subject of
  // their own cases (PR-L2-5a to PR-L2-5d), so a route added under another admin path does not change this list.
  const isRolPath = (path: string | undefined) =>
    path === ROL_PATH || (path ?? "").startsWith(`${ROL_PATH}/`);
  // PR-L2-6: the Entry Offering routes (API-ADM-ENT-SALES-*), asserted by their own case in the same way.
  const isSalesPath = (path: string | undefined) =>
    path === SALES_LIST_PATH || (path ?? "").startsWith(`${SALES_LIST_PATH}/`);
  const MIDDLEWARE_AND_RPC = [
    ["ALL", "/*"],
    ["ALL", "/*"],
    // Issue #63: the non-Error throw middleware, right after secureHeaders.
    ["ALL", "/*"],
    ["ALL", "/api/v1/*"],
    ["ALL", "/*"],
    ["ALL", "/api/v1/*"],
    ["ALL", "/auth/*"],
    ["ALL", "/*"],
    ["ALL", "/api/v1/*"],
    ["ALL", "/api/v1/*"],
    // PR-L2-3 / PR-GK-4 / PR-GK-5: the twelve public read routes are mounted first (mountRpcRoutes), each as a guard entry, a
    // query validator entry and a handler entry, in the order API-PUB-001, 002, 003, 004, 005, 012, 010, 011, 006, 007, 008, 009
    // (仕様による変更（UCR-110-029）: the last four are the Karaoke reads).
    ...[
      "/api/v1/public/event",
      "/api/v1/public/faqs",
      "/api/v1/public/announcements",
      "/api/v1/public/announcements/:announcement_ref",
      "/api/v1/public/entry-offerings",
      "/api/v1/public/sponsor-logos",
      "/api/v1/public/goods",
      "/api/v1/public/goods/:goods_ref",
      "/api/v1/public/karaoke/sales",
      "/api/v1/public/karaoke/days/:date/buckets",
      "/api/v1/public/karaoke/days/:date/slots",
      "/api/v1/public/karaoke/slots/:slot_ref",
    ].flatMap((path) => [
      ["GET", path],
      ["GET", path],
      ["GET", path],
    ]),
    // The RPC route is registered as a guard entry and a handler entry.
    ["GET", "/api/v1/self/principal"],
    ["GET", "/api/v1/self/principal"],
    // API-AUTH-002 (guard + handler) and API-AUTH-004 (guard + body validator + handler).
    ["GET", "/api/v1/self/profile"],
    ["GET", "/api/v1/self/profile"],
    ["PATCH", "/api/v1/self/profile"],
    ["PATCH", "/api/v1/self/profile"],
    ["PATCH", "/api/v1/self/profile"],
    // API-AUTH-003 (guard + body validator + handler).
    ["POST", "/api/v1/self/profile/provision"],
    ["POST", "/api/v1/self/profile/provision"],
    ["POST", "/api/v1/self/profile/provision"],
    // API-PUR-ELG-001 (guard + body validator + handler).
    ["POST", "/api/v1/self/purchases/eligibility"],
    ["POST", "/api/v1/self/purchases/eligibility"],
    ["POST", "/api/v1/self/purchases/eligibility"],
    // API-ORD-003 (guard + handler; no query validator: the Operation reads no query, Q14(a)).
    ["GET", "/api/v1/self/orders/:order_ref"],
    ["GET", "/api/v1/self/orders/:order_ref"],
    // API-ORD-001 (guard + query validator + handler), added to the same builder after the detail (PR-L1-2e-1b).
    ["GET", "/api/v1/self/orders"],
    ["GET", "/api/v1/self/orders"],
    ["GET", "/api/v1/self/orders"],
    // 仕様による変更（PR-L1-5b、UCR-110-034）: API-TKT-001 (guard + query validator + handler), then API-TKT-002 (guard +
    // handler; the Operation reads no query).
    ["GET", "/api/v1/self/entry-tickets"],
    ["GET", "/api/v1/self/entry-tickets"],
    ["GET", "/api/v1/self/entry-tickets"],
    ["GET", "/api/v1/self/entry-tickets/:ticket_ref"],
    ["GET", "/api/v1/self/entry-tickets/:ticket_ref"],
    // 仕様による変更（PR-L1-5c、UCR-110-035）: API-TKT-003 (guard + admission + handler).
    ["GET", "/api/v1/self/entry-tickets/:ticket_ref/qr"],
    ["GET", "/api/v1/self/entry-tickets/:ticket_ref/qr"],
    ["GET", "/api/v1/self/entry-tickets/:ticket_ref/qr"],
    // PR-L2-4a / PR-L2-4b: the admin Role Assignment builder, in this order: API-ADM-ROL-001 (guard, query validator,
    // handler), API-ADM-ROL-002 (guard, body validator, admission, handler) and API-ADM-ROL-003 (guard, body validator,
    // reference check, admission, handler; the body since UCR-110-026). Always mounted: the app without its Role Assignment store answers 503.
    ...SALES_ENTRIES,
    ...ROL_ENTRIES,
  ];
  const SELF_AND_BEFORE = MIDDLEWARE_AND_RPC.filter(([, path]) => !isAdminPath(path));
  const HEALTH = [
    ["GET", "/internal/health/live"],
    ["GET", "/internal/health/ready"],
  ];
  const AUTH_PATHS = [
    ["GET", "/auth/get-session"],
    ["GET", "/auth/token"],
    ["GET", "/auth/verify-email"],
    ["GET", "/auth/magic-link/verify"],
    ["POST", "/auth/sign-up/email"],
    ["POST", "/auth/sign-in/email"],
    ["POST", "/auth/sign-in/social"],
    ["POST", "/auth/sign-in/email-otp"],
    ["POST", "/auth/sign-in/magic-link"],
    ["POST", "/auth/sign-out"],
    ["POST", "/auth/send-verification-email"],
    ["POST", "/auth/request-password-reset"],
    ["POST", "/auth/reset-password"],
    ["POST", "/auth/email-otp/send-verification-otp"],
    ["POST", "/auth/email-otp/verify-email"],
  ];
  const allRoutesOf = (r: Rig) => r.app.routes.map(({ method, path }) => [method, path]);
  /** The mounted routes without the admin entries (the Role Assignment ones are asserted in order by the case below). */
  const routesOf = (r: Rig) => allRoutesOf(r).filter(([, path]) => !isAdminPath(path));

  it("exports exactly the five runtime names and keeps the three type exports", async () => {
    const module = await import("../../apps/api/src/api/app.ts");
    expect(Object.keys(module).sort()).toEqual([
      "ApiFailure",
      "createApp",
      "requireCapability",
      "requirePrincipal",
      "requireVerifiedEmail",
    ]);
    expectTypeOf<AppDependencies>().toHaveProperty("webOrigin");
    expectTypeOf<AppDependencies>().toHaveProperty("ready");
    expectTypeOf<AppRateLimit>().toHaveProperty("limiter");
    expectTypeOf<ApiEnvironment>().toHaveProperty("Variables");
  });

  it("the minimal app mounts the recorded (method, path) list", () => {
    expect(routesOf(minimalRig())).toEqual([...SELF_AND_BEFORE, ...HEALTH]);
  });

  it("the app with an auth proxy and a rate limit mounts the recorded (method, path) list", () => {
    const authRoutes = AUTH_PATHS.flatMap(([method, path]) => [
      [method, path],
      ["OPTIONS", path],
    ]);
    expect(routesOf(fullRig())).toEqual([...SELF_AND_BEFORE, ...authRoutes, ...HEALTH]);
  });

  it("every app mounts the three admin Role Assignment routes, GET and POST on /api/v1/admin/role-assignments and POST on its deactivate path (3, 4 and 4 entries) as one contiguous block after the last self route and before the auth proxy (admin routes of other resources may sit in between), and no other path under /api/v1/admin/role-assignments: the app without its Role Assignment store answers 503, so they are not conditional (PR-L2-4a, PR-L2-4b)", () => {
    for (const r of [minimalRig(), fullRig()]) {
      // Admin routes of other resources (PR-L2-5a to PR-L2-5d) may be mounted between the self routes and the auth proxy;
      // they are left out so the position is read relative to the self routes and the auth proxy, not as an absolute index.
      const all = allRoutesOf(r).filter(([, path]) => !isAdminPath(path) || isRolPath(path));
      const onRoleAssignments = all.filter(([, path]) => isRolPath(path));
      expect(onRoleAssignments).toEqual(ROL_ENTRIES);
      // The twelve entries are contiguous.
      const start = all.findIndex(([, path]) => isRolPath(path));
      expect(all.slice(start, start + ROL_ENTRIES.length)).toEqual(ROL_ENTRIES);
      // Directly before them is the last self route (the Entry QR; 仕様による変更（PR-L1-5c、UCR-110-035）);
      // directly after, the auth proxy or the health routes.
      expect(all[start - 1]).toEqual(["GET", "/api/v1/self/entry-tickets/:ticket_ref/qr"]);
      expect(
        all
          .slice(start + ROL_ENTRIES.length)
          .some(([, path]) => (path ?? "").startsWith("/api/v1/self")),
      ).toBe(false);
    }
  });

  it("every app mounts the three admin Entry Offering routes, GET on /api/v1/admin/entry-offerings and GET and PATCH on its :offering_ref path (3, 3 and 5 entries) as one contiguous block after the last self route and before the auth proxy (admin routes of other resources may sit in between), and no other path under /api/v1/admin/entry-offerings: the app without its Entry Offering store answers 503, so they are not conditional (PR-L2-6)", () => {
    for (const r of [minimalRig(), fullRig()]) {
      // Admin routes of other resources may be mounted between the self routes and the auth proxy; they are left out so the
      // position is read relative to the self routes and the auth proxy, not as an absolute index.
      const all = allRoutesOf(r).filter(([, path]) => !isAdminPath(path) || isSalesPath(path));
      const onEntryOfferings = all.filter(([, path]) => isSalesPath(path));
      expect(onEntryOfferings).toEqual(SALES_ENTRIES);
      // The eleven entries are contiguous.
      const start = all.findIndex(([, path]) => isSalesPath(path));
      expect(all.slice(start, start + SALES_ENTRIES.length)).toEqual(SALES_ENTRIES);
      // Directly before them is the last self route (the Entry Ticket QR since PR-L1-5c, UCR-110-035, mounted after the
      // Entry Ticket detail of PR-L1-5b and the owner Order routes); after them, no self route.
      expect(all[start - 1]).toEqual(["GET", "/api/v1/self/entry-tickets/:ticket_ref/qr"]);
      expect(
        all
          .slice(start + SALES_ENTRIES.length)
          .some(([, path]) => (path ?? "").startsWith("/api/v1/self")),
      ).toBe(false);
    }
  });

  it("the app with a purchaseStart dependency mounts the recorded list plus the four entries of POST /api/v1/self/purchases/entry, of POST /api/v1/self/purchases/cart and of POST /api/v1/self/orders/:order_ref/checkout (guard, body validator, admission, handler each), and nothing else changes (PR-L1-2d, PR-L1-2d-2)", () => {
    const ENTRY = "/api/v1/self/purchases/entry";
    const CART = "/api/v1/self/purchases/cart";
    const authRoutes = AUTH_PATHS.flatMap(([method, path]) => [
      [method, path],
      ["OPTIONS", path],
    ]);
    const withEntry = routesOf(fullRig({ purchaseStart: true }));
    expect(withEntry.filter(([, path]) => path === ENTRY)).toEqual([
      ["POST", ENTRY],
      ["POST", ENTRY],
      ["POST", ENTRY],
      ["POST", ENTRY],
    ]);
    expect(withEntry.filter(([, path]) => path === CART)).toEqual([
      ["POST", CART],
      ["POST", CART],
      ["POST", CART],
      ["POST", CART],
    ]);
    const CHECKOUT = "/api/v1/self/orders/:order_ref/checkout";
    expect(withEntry.filter(([, path]) => path === CHECKOUT)).toEqual([
      ["POST", CHECKOUT],
      ["POST", CHECKOUT],
      ["POST", CHECKOUT],
      ["POST", CHECKOUT],
    ]);
    expect(
      withEntry.filter(([, path]) => path !== ENTRY && path !== CART && path !== CHECKOUT),
    ).toEqual([...SELF_AND_BEFORE, ...authRoutes, ...HEALTH]);
    // The minimal app (no purchase start dependency) never has the route; no other purchase start path exists.
    expect(routesOf(minimalRig()).some(([, path]) => path === ENTRY || path === CART)).toBe(false);
    expect(
      withEntry.filter(
        ([, path]) =>
          (path ?? "").startsWith("/api/v1/self/purchases/") &&
          path !== ENTRY &&
          path !== CART &&
          !(path ?? "").endsWith("/eligibility"),
      ),
    ).toEqual([]);
  });

  it("the app with an orderCancellation dependency mounts POST /api/v1/self/orders/:order_ref/cancel (a guard, a body validator and a handler at least, POST only) and nothing else changes; the apps without it never have the path (PR-L1-2e-3)", () => {
    const CANCEL = "/api/v1/self/orders/:order_ref/cancel";
    const authRoutes = AUTH_PATHS.flatMap(([method, path]) => [
      [method, path],
      ["OPTIONS", path],
    ]);
    const withCancel = routesOf(fullRig({ orderCancellation: true }));
    const onCancel = withCancel.filter(([, path]) => path === CANCEL);
    expect(onCancel.length).toBeGreaterThanOrEqual(3);
    for (const [method] of onCancel) expect(method).toBe("POST");
    expect(withCancel.filter(([, path]) => path !== CANCEL)).toEqual([
      ...SELF_AND_BEFORE,
      ...authRoutes,
      ...HEALTH,
    ]);
    expect(routesOf(minimalRig()).some(([, path]) => path === CANCEL)).toBe(false);
    expect(routesOf(fullRig({ purchaseStart: true })).some(([, path]) => path === CANCEL)).toBe(
      false,
    );
  });

  it("no staff or webhook path, no path under /api/v1/admin/role-assignments but the three Role Assignment routes (GET and POST /api/v1/admin/role-assignments, POST its deactivate path), no path under /api/v1/admin/entry-offerings but the three Entry Offering routes (GET /api/v1/admin/entry-offerings, GET and PATCH its :offering_ref path), no public path but the twelve public read paths (the eight of PR-L2-3 / PR-GK-4 and the four Karaoke ones of PR-GK-5, UCR-110-029) and no self path other than principal, profile, the purchase eligibility, the order list, the order detail and the Entry Ticket list, detail and QR is mounted", () => {
    const publicReadPaths = [
      "/api/v1/public/event",
      "/api/v1/public/faqs",
      "/api/v1/public/announcements",
      "/api/v1/public/announcements/:announcement_ref",
      "/api/v1/public/entry-offerings",
      "/api/v1/public/sponsor-logos",
      "/api/v1/public/goods",
      "/api/v1/public/goods/:goods_ref",
      // 仕様による変更（UCR-110-029）
      "/api/v1/public/karaoke/sales",
      "/api/v1/public/karaoke/days/:date/buckets",
      "/api/v1/public/karaoke/days/:date/slots",
      "/api/v1/public/karaoke/slots/:slot_ref",
    ];
    for (const r of [minimalRig(), fullRig()]) {
      for (const [method, path] of allRoutesOf(r) as [string, string][]) {
        if (isRolPath(path)) {
          expect([ROL_PATH, DEACTIVATE_PATH], path).toContain(path);
          expect(path === ROL_PATH ? ["GET", "POST"] : ["POST"], path).toContain(method);
        }
        if (isSalesPath(path)) {
          expect([SALES_LIST_PATH, SALES_DETAIL_PATH], path).toContain(path);
          expect(path === SALES_LIST_PATH ? ["GET"] : ["GET", "PATCH"], path).toContain(method);
        }
        if (path.startsWith("/api/v1/public")) {
          expect(publicReadPaths, path).toContain(path);
          expect(method, path).toBe("GET");
        }
        for (const prefix of ["/api/v1/staff", "/api/v1/webhooks"])
          expect(path.startsWith(prefix), path).toBe(false);
        if (path.startsWith("/api/v1/self/"))
          expect([
            "/api/v1/self/principal",
            "/api/v1/self/profile",
            "/api/v1/self/profile/provision",
            "/api/v1/self/purchases/eligibility",
            "/api/v1/self/orders",
            "/api/v1/self/orders/:order_ref",
            "/api/v1/self/orders/:order_ref/cancel",
            // 仕様による変更（PR-L1-5b、UCR-110-034）
            "/api/v1/self/entry-tickets",
            "/api/v1/self/entry-tickets/:ticket_ref",
            // 仕様による変更（PR-L1-5c、UCR-110-035）
            "/api/v1/self/entry-tickets/:ticket_ref/qr",
          ]).toContain(path);
      }
    }
  });
});
