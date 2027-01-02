import {
  type AppType,
  announcementRefParamSchema,
  type CurrentProfile,
  cartPurchaseRequestSchema,
  cartPurchaseResponseSchema,
  createPublicReadRpc,
  createPublicRpc,
  createSelfCartPurchaseRpc,
  createSelfOrdersRpc,
  currentProfileSchema,
  type ErrorCode,
  emptyPublicQuerySchema,
  entryPurchaseRequestSchema,
  entryPurchaseResponseSchema,
  errorSchema,
  errorStatuses,
  goodsRefParamSchema,
  type PrincipalNavigation,
  principalNavigationSchema,
  provisionCurrentProfileRequestSchema,
  publicAnnouncementListSchema,
  publicAnnouncementSchema,
  publicBusinessDateParamSchema,
  publicEntryOfferingListSchema,
  publicEventSchema,
  publicFaqListSchema,
  publicGoodsListSchema,
  publicGoodsSchema,
  publicKaraokeBucketListSchema,
  publicKaraokeSalesSchema,
  publicKaraokeSlotDetailSchema,
  publicKaraokeSlotListSchema,
  publicKaraokeSlotSchema,
  publicSponsorLogoListSchema,
  purchaseEligibilityRequestSchema,
  purchaseEligibilityResponseSchema,
  slotRefParamSchema,
  successSchema,
  type UpdateCurrentProfileRequest,
  updateCurrentProfileRequestSchema,
} from "@off-r39x/api-contract";
import type { Context, Env } from "hono";
import { hc } from "hono/client";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
  announcementDetailDto,
  announcementListDtos,
  eventDto,
  faqDtos,
  goodsDtos,
  KARAOKE_DATE,
  KARAOKE_SLOT_REFS,
  karaokeBucketDtos,
  karaokeSalesDto,
  karaokeSlotDetailDtoOf,
  karaokeSlotDtos,
  karaokeSlotRows,
  logoDtos,
  offeringDtos,
} from "../harness/api/public-read.ts";

// PR-S0-1a C1: pins the public surface and the envelope/Principal schemas of
// @off-r39x/api-contract. The expected values were recorded by running the pre-split
// packages/api-contract/src/index.ts, not derived from the implementation. Everything is addressed
// through the package name, so the file split in PR-S0-1a (schemas/*.ts, rpc.ts) must not require
// changing this file. Static only: synthetic UUIDs, no network, database or environment variables.
// The compile-time assertions (expectTypeOf) are no-ops under vitest; `pnpm typecheck` for the
// tests workspace enforces them.

const PROFILE_REF = "00000000-0000-4000-8000-000000000001";
const REQUEST_ID = "00000000-0000-4000-8000-000000000002";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
// PR-L2-1a C1: the profile Operations (API-AUTH-002/004, SPEC-110 §25) widen the surface. These
// expectations changed by the specification (two new routes and their schemas), not by the
// implementation: the exports, route list and builder dependencies below follow the plan.
// PR-L1-2b C1: API-PUR-ELG-001 (SPEC-110 §28, TC-DEV-API-002-001) adds three runtime exports (the builder
// createSelfOrdersRpc and the two schemas, 27 in all, including PR-GK-4) and one route, POST /api/v1/self/purchases/eligibility. These
// expectations changed by the specification (a new Operation), not by the implementation.
// PR-L1-2d C1: API-PUR-ENTRY-001 (SPEC-110 API-PUR-ENTRY-001, TC-DEV-API-002-001) adds three runtime exports (the builder
// createSelfPurchaseStartRpc and the two schemas, 30 in all) and one route in its own builder, POST /api/v1/self/purchases/entry.
// createSelfOrdersRpc still registers the eligibility route only. These expectations changed by the specification (a new
// Operation), not by the implementation.
// PR-L1-2d-2 C1: API-PUR-CART-001 (SPEC-110 API-PUR-CART-001, TC-DEV-API-002-001) adds three runtime exports (the builder
// createSelfCartPurchaseRpc and cartPurchaseRequestSchema / cartPurchaseResponseSchema, 33 in all). These expectations
// changed by the specification (a new Operation), not by the implementation.
// PR-L2-1b C1: API-AUTH-003 (SPEC-110 §25) adds one more route and its request schema. Again a change by
// the specification, not by the implementation (the export count becomes eight and the builder gains
// profileProvision).
const PROFILE: CurrentProfile = {
  profile_ref: PROFILE_REF,
  display_name: "synthetic name",
  updated_at: "2026-11-19T00:00:00.000Z",
};

const EXPECTED_ERROR_STATUSES = [
  ["MALFORMED_REQUEST", 400],
  ["VALIDATION_FAILED", 400],
  // PR-L1-4a: the SPEC-110 section 21 row added by PR #158 (UCR proposal W-2); section 32 steps 4-5 and SEC-PAY-007.
  ["WEBHOOK_SIGNATURE_INVALID", 400],
  ["AUTHENTICATION_REQUIRED", 401],
  ["EMAIL_VERIFICATION_REQUIRED", 403],
  ["AUTHORIZATION_DENIED", 403],
  ["RESOURCE_NOT_FOUND", 404],
  ["METHOD_NOT_ALLOWED", 405],
  ["STATE_CONFLICT", 409],
  ["SOLD_OUT", 409],
  ["SLOT_UNAVAILABLE", 409],
  ["SLOT_GENERATION_OVERLAP", 409],
  ["INVENTORY_UNAVAILABLE", 409],
  ["PURCHASE_LIMIT_EXCEEDED", 409],
  ["IDEMPOTENCY_KEY_REUSED", 409],
  ["BUSINESS_OPPORTUNITY_EXPIRED", 410],
  ["PAYLOAD_TOO_LARGE", 413],
  ["UNSUPPORTED_MEDIA_TYPE", 415],
  ["RATE_LIMIT_EXCEEDED", 429],
  ["DOMAIN_RULE_VIOLATION", 422],
  ["OUTSIDE_CHECKIN_WINDOW", 422],
  ["STRIPE_TEMPORARY_FAILURE", 424],
  ["DATABASE_TEMPORARY_FAILURE", 503],
  ["AUTH_SERVICE_TEMPORARY_FAILURE", 503],
  ["TEMPORARY_UNAVAILABLE", 503],
  ["CONSISTENCY_REVIEW_REQUIRED", 409],
  ["INTERNAL_ERROR", 500],
];

const principal: PrincipalNavigation = {
  profile_ref: PROFILE_REF,
  capabilities: ["capability.synthetic"],
  has_staff_role: false,
  has_administrator_role: true,
};

type ParseSummary =
  | { success: true; data: unknown }
  | { success: false; issues: [string, PropertyKey[]][] };

function summarize(result: z.ZodSafeParseResult<unknown>): ParseSummary {
  return result.success
    ? { success: true, data: result.data }
    : {
        success: false,
        issues: result.error.issues.map(({ code, path }) => [code, path]),
      };
}

function errorEnvelope(
  error: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    error: {
      code: "METHOD_NOT_ALLOWED",
      message: "synthetic message",
      request_id: REQUEST_ID,
      retryable: false,
      details: null,
      ...error,
    },
    ...top,
  };
}

function successEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { data: { name: "synthetic" }, meta: { request_id: REQUEST_ID }, ...overrides };
}

function buildApp(
  principalValue: () => PrincipalNavigation = () => principal,
  profileValue: () => CurrentProfile = () => PROFILE,
  requestId: () => string = () => REQUEST_ID,
) {
  const pass = async (_c: Context<Env>, next: () => Promise<void>) => {
    await next();
  };
  return createPublicRpc<Env>({
    guard: pass,
    principal: (_c: Context<Env>) => principalValue(),
    requestId: (_c: Context<Env>) => requestId(),
    profileRead: { guard: pass, load: async (_c: Context<Env>) => profileValue() },
    profileUpdate: { guard: pass, body: pass, save: async (_c: Context<Env>) => profileValue() },
    profileProvision: {
      guard: pass,
      body: pass,
      provision: async (_c: Context<Env>) => ({ created: true, profile: profileValue() }),
    },
  });
}

// PR-L2-3 C1: the six public read Operations (API-PUB-001..005, API-PUB-012, SPEC-110 section 26 / 26.1)
// widen the surface: nine runtime exports (the query and path schemas, the five response schemas, the Logo
// list schema and the builder) and six routes. These expectations changed by the specification, not by the
// implementation. moneySchema (SPEC-110 section 11) is internal to the package and is not exported
// (assumption recorded in the PR-L2-3 test report).
function buildPublicReadApp(requestId: () => string = () => REQUEST_ID) {
  const pass = async (_c: Context<Env>, next: () => Promise<void>) => {
    await next();
  };
  return createPublicReadRpc<Env>({
    requestId: (_c: Context<Env>) => requestId(),
    guard: pass,
    query: pass,
    event: { load: async (_c: Context<Env>) => eventDto() },
    faqs: { load: async (_c: Context<Env>) => ({ items: faqDtos() }) },
    announcements: { load: async (_c: Context<Env>) => ({ items: announcementListDtos() }) },
    announcement: { load: async (_c: Context<Env>) => announcementDetailDto() },
    entryOfferings: { load: async (_c: Context<Env>) => ({ items: offeringDtos() }) },
    sponsorLogos: { load: async (_c: Context<Env>) => ({ items: logoDtos() }) },
    goods: { load: async (_c: Context<Env>) => ({ items: goodsDtos() }) },
    goodsDetail: {
      load: async (_c: Context<Env>) => goodsDtos()[0] as ReturnType<typeof goodsDtos>[number],
    },
    // 仕様による変更（UCR-110-029）: PR-GK-5 adds the four Karaoke loaders (API-PUB-006..009), after the Goods ones.
    karaokeSales: { load: async (_c: Context<Env>) => karaokeSalesDto("SALES_STOPPED") },
    karaokeBuckets: { load: async (_c: Context<Env>) => ({ items: karaokeBucketDtos() }) },
    karaokeSlots: { load: async (_c: Context<Env>) => ({ items: karaokeSlotDtos() }) },
    karaokeSlotDetail: {
      load: async (_c: Context<Env>) =>
        karaokeSlotDetailDtoOf(
          karaokeSlotRows()[0] as ReturnType<typeof karaokeSlotRows>[number],
          "SALES_STOPPED",
        ),
    },
  });
}
const PUBLIC_READ_PATHS = [
  ["/api/v1/public/event", () => eventDto()],
  ["/api/v1/public/faqs", () => ({ items: faqDtos() })],
  ["/api/v1/public/announcements", () => ({ items: announcementListDtos() })],
  [
    "/api/v1/public/announcements/00000000-0000-4000-8000-0000000000a1",
    () => announcementDetailDto(),
  ],
  ["/api/v1/public/entry-offerings", () => ({ items: offeringDtos() })],
  ["/api/v1/public/sponsor-logos", () => ({ items: logoDtos() })],
  ["/api/v1/public/goods", () => ({ items: goodsDtos() })],
  ["/api/v1/public/goods/00000000-0000-4000-8000-000000000061", () => goodsDtos()[0]],
  ["/api/v1/public/karaoke/sales", () => karaokeSalesDto("SALES_STOPPED")],
  [`/api/v1/public/karaoke/days/${KARAOKE_DATE}/buckets`, () => ({ items: karaokeBucketDtos() })],
  [`/api/v1/public/karaoke/days/${KARAOKE_DATE}/slots`, () => ({ items: karaokeSlotDtos() })],
  [
    `/api/v1/public/karaoke/slots/${KARAOKE_SLOT_REFS[0]}`,
    () =>
      karaokeSlotDetailDtoOf(
        karaokeSlotRows()[0] as ReturnType<typeof karaokeSlotRows>[number],
        "SALES_STOPPED",
      ),
  ],
] as const;

describe("TC-DEV-API-002-001 public surface of @off-r39x/api-contract", () => {
  // S0-3a adds errorRetryable (SPEC-110 section 21 Retryable column); L2-1a adds the two profile
  // schemas. The five earlier values are unchanged. S0-3b: SPEC-110 section 12 / 48.3 list schemas
  // (listDataSchema, listQuerySchema, pageQuery) are added (a change by the specification).
  // L2-1b adds provisionCurrentProfileRequestSchema (API-AUTH-003, SPEC-110 §25).
  // PR-GK-4 C1: API-PUB-010 / 011 (SPEC-110 section 26.2, UCR-110-015) add goodsRefParamSchema,
  // publicGoodsSchema and publicGoodsListSchema to the runtime surface and the two Goods routes to the
  // public read builder (after API-PUB-012). These expectations changed by the specification.
  // PR-L1-2b: API-PUR-ELG-001 (SPEC-110 section 28) adds createSelfOrdersRpc and the two eligibility
  // schemas (twenty-seven runtime values with PR-GK-4). These expectations changed by the specification.
  // PR-L1-2d: API-PUR-ENTRY-001 adds createSelfPurchaseStartRpc and the two Entry purchase schemas (thirty).
  // PR-L1-2d-2: API-PUR-CART-001 adds createSelfCartPurchaseRpc and the two Cart purchase schemas (thirty-three).
  // PR-L1-2e-1a: API-ORD-003 adds createSelfOrderStatusRpc, orderOutcomeOf, orderRefParamSchema and orderStatusResponseSchema (thirty-seven).
  // PR-L1-2e-1a C-1a-R: SEC-PAY-017 (UCR-180-008) adds receiptUrlHost, steps 1-5 of the Receipt URL check shared by the
  // response schema and the API-ORD-003 service (thirty-eight).
  // PR-L1-2e-1b: API-ORD-001 adds orderListQuerySchema and orderListResponseSchema (forty). orderListItemSchema is not exported.
  // PR-L1-2e-3: API-ORD-002 adds createSelfOrderCancelRpc, orderCancelRequestSchema and orderCancelResponseSchema (plan D-2 (4); forty-three).
  // orderListItemSchema is exported from schemas/orders.ts for the cancel response but is not part of the package index.
  // PR-L1-3c: API-CHK-001 adds createSelfCheckoutRpc, checkoutRequestSchema and checkoutResponseSchema (plan C4-b; forty-six).
  // PR-L2-4a: API-ADM-ROL-001 adds createAdminRolesRpc, roleAssignmentListQuerySchema and roleAssignmentListResponseSchema (plan C4;
  // forty-nine with the three of PR-L1-3c). The summary schema is not exported (PR-L2-4b exports what the grant and the deactivation need). AppType carries
  // GET /api/v1/admin/role-assignments (the expectTypeOf line below).
  // PR-L2-4b: API-ADM-ROL-002 / 003 add roleAssignmentGrantRequestSchema and roleAssignmentRefParamSchema (plan C4; fifty-one with the three of PR-L1-3c). F-1 case A (SPEC-110 UCR-110-026) adds
  // roleAssignmentDeactivateRequestSchema, the strict empty body of ROL-003 (fifty-two). The
  // summary schema stays internal (the builder validates the response with it). AppType carries POST /api/v1/admin/role-assignments and
  // POST /api/v1/admin/role-assignments/:role_assignment_ref/deactivate (the expectTypeOf lines below). These expectations changed by
  // the specification (SPEC-110 §48), not by the implementation.
  // PR-L2-6: API-ADM-ENT-SALES-001 / 002 / 003 add createAdminSalesRpc, entryOfferingListQuerySchema, entryOfferingListResponseSchema,
  // entryOfferingRefParamSchema and entryOfferingUpdateRequestSchema (plan C4; fifty-seven). The item schema stays internal
  // (the builder validates the responses with it); the detail schema is exported for the pre-commit response check (plan v1.9;
  // fifty-eight). AppType carries GET /api/v1/admin/entry-offerings, GET and PATCH
  // /api/v1/admin/entry-offerings/:offering_ref (the expectTypeOf lines below).
  // PR-GK-5: API-PUB-006..009 (SPEC-110 section 26.3, UCR-110-029) add publicBusinessDateParamSchema, slotRefParamSchema and the
  // five Karaoke response schemas (publicKaraokeSalesSchema, publicKaraokeBucketListSchema, publicKaraokeSlotSchema,
  // publicKaraokeSlotListSchema, publicKaraokeSlotDetailSchema) to the runtime surface (fifty-nine) and the four Karaoke
  // routes to the public read builder (after API-PUB-011). These expectations changed by the specification (仕様による変更).
  // PR-L2-5-0: SPEC-110 §46.1 (UCR-110-027) adds expectedUpdatedAtSchema, publicationCommandRequestSchema and
  // publicContentTextSchema, the shared request parts of the public content administration. These expectations changed by the
  // specification, not by the implementation.
  // PR-L2-5d-1: API-ADM-CNT-017 / 018 (SPEC-110 §47.1, §48.3.13) add createAdminSponsorLogosRpc, adminSponsorLogoDetailSchema,
  // sponsorLogoListQuerySchema, adminSponsorLogoListResponseSchema and sponsorLogoRefParamSchema (plan C4; v1.4 renamed the
  // two response schemas, API-ADM-READ-004). The request schemas of
  // API-ADM-CNT-019 / 020 / 021 are added by PR-L2-5d-2 / 5d-3. AppType carries GET /api/v1/admin/sponsor-logos and
  // GET /api/v1/admin/sponsor-logos/:logo_ref (the expectTypeOf lines below). These expectations changed by the specification
  // (SPEC-110 §46.1, §47.1), not by the implementation.
  // PR-L2-5c-1: API-ADM-CNT-009 / 010 (SPEC-110 §46, §48.3.10) add createAdminAnnouncementsRpc, adminAnnouncementListQuerySchema,
  // adminAnnouncementListItemSchema and adminAnnouncementDetailSchema (plan C4; seventy-one after PR-L2-5d-1). The path parameter
  // reuses announcementRefParamSchema. AppType carries GET /api/v1/admin/announcements and GET
  // /api/v1/admin/announcements/:announcement_ref (the expectTypeOf lines below). These expectations changed by the
  // specification, not by the implementation.
  // PR-L2-5a: API-ADM-CNT-001 / 002 (SPEC-110 §46, UCR-110-030) add createAdminEventRpc, adminEventSchema,
  // adminEventUpdateRequestSchema and adminEventQuerySchema (seventy-five after PR-L2-5d-1 and PR-L2-5c-1) and GET / PATCH
  // /api/v1/admin/event to AppType. These expectations changed by the specification, not by the implementation.
  // PR-L2-5d-2: API-ADM-CNT-019 / 020 (SPEC-110 §47.1, UCR-110-032) add sponsorLogoCreateRequestSchema and
  // sponsorLogoUpdateRequestSchema (seventy-seven), and the Sponsor Logo builder mounts POST and PATCH (the case below). These
  // expectations changed by the specification, not by the implementation.
  // Together: fifty-two + six (PR-L2-6) + seven (PR-GK-5) + three (PR-L2-5-0) + five (PR-L2-5d-1) + four (PR-L2-5c-1) + four
  // (PR-L2-5a) = eighty-one; with the six of PR-L2-5b-1, eighty-seven; with the two of PR-L2-5c-2, eighty-nine; with the two of PR-L2-5d-2, ninety-one;
  // with the two of PR-L2-5b-2, ninety-three; with the one of PR-L2-5d-3, ninety-four.
  // PR-L2-5b-1: API-ADM-CNT-003 / 004 (SPEC-110 §46, §48.3.9) add createAdminFaqsRpc, faqListQuerySchema, faqRefParamSchema,
  // adminFaqListItemSchema, adminFaqDetailSchema and adminFaqListResponseSchema (eighty-one, without PR-L2-6, with the five of PR-L2-5d-1, the four of PR-L2-5c-1 and the four of PR-L2-5a) and the
  // two FAQ reads to AppType. These expectations changed by the specification (two new Operations), not by the implementation.
  // PR-L2-5c-2: API-ADM-CNT-011 / 012 (SPEC-110 §46, §46.1) add adminAnnouncementCreateRequestSchema and
  // adminAnnouncementUpdateRequestSchema (eighty-three without PR-L2-6; eighty-nine with the six of PR-L2-6). AppType carries POST /api/v1/admin/announcements and PATCH
  // /api/v1/admin/announcements/:announcement_ref. These expectations changed by the specification (new Operations), not by the
  // implementation.
  // PR-L2-5d-2: the two request schemas of API-ADM-CNT-019 / 020 make eighty-five without PR-L2-6; with the six of PR-L2-6,
  // ninety-one.
  // PR-L2-5b-2: API-ADM-CNT-005 / 006 (SPEC-110 §46, §46.1) add adminFaqCreateRequestSchema and adminFaqUpdateRequestSchema
  // (eighty-seven without PR-L2-6; ninety-three with the six of PR-L2-6). AppType carries POST /api/v1/admin/faqs and PATCH
  // /api/v1/admin/faqs/:faq_ref. These expectations changed by the specification (new Operations), not by the implementation.
  // PR-L2-5c-3: API-ADM-CNT-013 / 014 / 016 (SPEC-110 §46, §46.1) add no runtime value (the body is
  // publicationCommandRequestSchema, exported since PR-L2-5-0; still eighty-seven without PR-L2-6, ninety-three with it). AppType
  // carries POST /api/v1/admin/announcements/:announcement_ref/publish, /archive and /restore-draft (the expectTypeOf lines below).
  // These expectations changed by the specification (new Operations), not by the implementation.
  // PR-L2-5b-3: API-ADM-CNT-007 / 008 / 015 (SPEC-110 §46, §46.1) add no runtime value (still eighty-seven without PR-L2-6,
  // ninety-three with it). AppType carries POST /api/v1/admin/faqs/:faq_ref/publish, /archive and /restore-draft (the expectTypeOf
  // lines below). These expectations changed by the specification (new Operations), not by the implementation.
  // PR-L2-5d-3: sponsorLogoPublicationRequestSchema of API-ADM-CNT-021 (SPEC-110 §47.1) makes eighty-eight without PR-L2-6,
  // ninety-four with it.
  // PR-L1-5b: API-TKT-001 / 002 (SPEC-110 §33, UCR-110-034) add createSelfEntryTicketsRpc, entryTicketListQuerySchema,
  // entryTicketListResponseSchema, entryTicketDetailResponseSchema and ticketRefParamSchema (ninety-three without PR-L2-6,
  // ninety-nine with it) and the two Entry Ticket reads to AppType. These expectations changed by the specification
  // (仕様による変更), not by the implementation.
  // PR-L1-5c: API-TKT-003 (SPEC-110 §33, UCR-110-035) adds entryTicketQrResponseSchema (ninety-four without PR-L2-6, one
  // hundred with it), the `qr` entry of createSelfEntryTicketsRpc and the QR read to AppType. These expectations changed by
  // the specification.
  it("exports exactly the one hundred runtime values", async () => {
    const surface = await import("@off-r39x/api-contract");
    expect(Object.keys(surface).sort()).toEqual([
      "adminAnnouncementCreateRequestSchema",
      "adminAnnouncementDetailSchema",
      "adminAnnouncementListItemSchema",
      "adminAnnouncementListQuerySchema",
      "adminAnnouncementUpdateRequestSchema",
      "adminEventQuerySchema",
      "adminEventSchema",
      "adminEventUpdateRequestSchema",
      "adminFaqCreateRequestSchema",
      "adminFaqDetailSchema",
      "adminFaqListItemSchema",
      "adminFaqListResponseSchema",
      "adminFaqUpdateRequestSchema",
      "adminSponsorLogoDetailSchema",
      "adminSponsorLogoListResponseSchema",
      "announcementRefParamSchema",
      "cartPurchaseRequestSchema",
      "cartPurchaseResponseSchema",
      "checkoutRequestSchema",
      "checkoutResponseSchema",
      "createAdminAnnouncementsRpc",
      "createAdminEventRpc",
      "createAdminFaqsRpc",
      "createAdminRolesRpc",
      "createAdminSalesRpc",
      "createAdminSponsorLogosRpc",
      "createPublicReadRpc",
      "createPublicRpc",
      "createSelfCartPurchaseRpc",
      "createSelfCheckoutRpc",
      "createSelfEntryTicketsRpc",
      "createSelfOrderCancelRpc",
      "createSelfOrderStatusRpc",
      "createSelfOrdersRpc",
      "createSelfPurchaseStartRpc",
      "currentProfileSchema",
      "emptyPublicQuerySchema",
      "entryOfferingDetailSchema",
      "entryOfferingListQuerySchema",
      "entryOfferingListResponseSchema",
      "entryOfferingRefParamSchema",
      "entryOfferingUpdateRequestSchema",
      "entryPurchaseRequestSchema",
      "entryPurchaseResponseSchema",
      "entryTicketDetailResponseSchema",
      "entryTicketListQuerySchema",
      "entryTicketListResponseSchema",
      "entryTicketQrResponseSchema",
      "errorRetryable",
      "errorSchema",
      "errorStatuses",
      "expectedUpdatedAtSchema",
      "faqListQuerySchema",
      "faqRefParamSchema",
      "goodsRefParamSchema",
      "listDataSchema",
      "listQuerySchema",
      "orderCancelRequestSchema",
      "orderCancelResponseSchema",
      "orderListQuerySchema",
      "orderListResponseSchema",
      "orderOutcomeOf",
      "orderRefParamSchema",
      "orderStatusResponseSchema",
      "pageQuery",
      "principalNavigationSchema",
      "provisionCurrentProfileRequestSchema",
      "publicAnnouncementListSchema",
      "publicAnnouncementSchema",
      "publicBusinessDateParamSchema",
      "publicContentTextSchema",
      "publicEntryOfferingListSchema",
      "publicEventSchema",
      "publicFaqListSchema",
      "publicGoodsListSchema",
      "publicGoodsSchema",
      "publicKaraokeBucketListSchema",
      "publicKaraokeSalesSchema",
      "publicKaraokeSlotDetailSchema",
      "publicKaraokeSlotListSchema",
      "publicKaraokeSlotSchema",
      "publicSponsorLogoListSchema",
      "publicationCommandRequestSchema",
      "purchaseEligibilityRequestSchema",
      "purchaseEligibilityResponseSchema",
      "receiptUrlHost",
      "roleAssignmentDeactivateRequestSchema",
      "roleAssignmentGrantRequestSchema",
      "roleAssignmentListQuerySchema",
      "roleAssignmentListResponseSchema",
      "roleAssignmentRefParamSchema",
      "slotRefParamSchema",
      "sponsorLogoCreateRequestSchema",
      "sponsorLogoListQuerySchema",
      "sponsorLogoPublicationRequestSchema",
      "sponsorLogoRefParamSchema",
      "sponsorLogoUpdateRequestSchema",
      "successSchema",
      "ticketRefParamSchema",
      "updateCurrentProfileRequestSchema",
    ]);
    for (const schema of [
      announcementRefParamSchema,
      emptyPublicQuerySchema,
      publicAnnouncementListSchema,
      publicAnnouncementSchema,
      publicEntryOfferingListSchema,
      publicEventSchema,
      publicFaqListSchema,
      publicSponsorLogoListSchema,
      goodsRefParamSchema,
      publicGoodsSchema,
      publicGoodsListSchema,
      publicBusinessDateParamSchema,
      slotRefParamSchema,
      publicKaraokeSalesSchema,
      publicKaraokeBucketListSchema,
      publicKaraokeSlotSchema,
      publicKaraokeSlotListSchema,
      publicKaraokeSlotDetailSchema,
      purchaseEligibilityRequestSchema,
      purchaseEligibilityResponseSchema,
      entryPurchaseRequestSchema,
      entryPurchaseResponseSchema,
      cartPurchaseRequestSchema,
      cartPurchaseResponseSchema,
    ])
      expect(typeof schema.safeParse).toBe("function");
    expect(typeof createSelfCartPurchaseRpc).toBe("function");
    expect(currentProfileSchema.safeParse(PROFILE).success).toBe(true);
    expect(updateCurrentProfileRequestSchema.safeParse({ display_name: null }).success).toBe(true);
    expect(provisionCurrentProfileRequestSchema.safeParse({}).success).toBe(true);
    expect(provisionCurrentProfileRequestSchema.safeParse({ display_name: null }).success).toBe(
      false,
    );
  });

  it("keeps the public type exports (compile-time only)", () => {
    expectTypeOf<ErrorCode>().toEqualTypeOf<
      | "MALFORMED_REQUEST"
      | "VALIDATION_FAILED"
      | "WEBHOOK_SIGNATURE_INVALID"
      | "AUTHENTICATION_REQUIRED"
      | "EMAIL_VERIFICATION_REQUIRED"
      | "AUTHORIZATION_DENIED"
      | "RESOURCE_NOT_FOUND"
      | "METHOD_NOT_ALLOWED"
      | "STATE_CONFLICT"
      | "SOLD_OUT"
      | "SLOT_UNAVAILABLE"
      | "SLOT_GENERATION_OVERLAP"
      | "INVENTORY_UNAVAILABLE"
      | "PURCHASE_LIMIT_EXCEEDED"
      | "IDEMPOTENCY_KEY_REUSED"
      | "BUSINESS_OPPORTUNITY_EXPIRED"
      | "PAYLOAD_TOO_LARGE"
      | "UNSUPPORTED_MEDIA_TYPE"
      | "RATE_LIMIT_EXCEEDED"
      | "DOMAIN_RULE_VIOLATION"
      | "OUTSIDE_CHECKIN_WINDOW"
      | "STRIPE_TEMPORARY_FAILURE"
      | "DATABASE_TEMPORARY_FAILURE"
      | "AUTH_SERVICE_TEMPORARY_FAILURE"
      | "TEMPORARY_UNAVAILABLE"
      | "CONSISTENCY_REVIEW_REQUIRED"
      | "INTERNAL_ERROR"
    >();
    expectTypeOf<PrincipalNavigation>().toEqualTypeOf<{
      profile_ref: string;
      capabilities: string[];
      has_staff_role: boolean;
      has_administrator_role: boolean;
    }>();
    expectTypeOf<CurrentProfile>().toEqualTypeOf<{
      profile_ref: string;
      display_name: string | null;
      updated_at: string;
    }>();
    expectTypeOf<UpdateCurrentProfileRequest>().toEqualTypeOf<{ display_name: string | null }>();
    // PR-L2-3: AppType is no longer the self builder alone; it carries the six public read routes too.
    const client = hc<AppType>("http://api.example.test");
    expectTypeOf(client.api.v1.self.principal.$get).toBeFunction();
    expectTypeOf(client.api.v1.self.profile.$get).toBeFunction();
    expectTypeOf(client.api.v1.self.profile.$patch).toBeFunction();
    expectTypeOf(client.api.v1.public.event.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.faqs.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.announcements.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.announcements[":announcement_ref"].$get).toBeFunction();
    expectTypeOf(client.api.v1.public["entry-offerings"].$get).toBeFunction();
    expectTypeOf(client.api.v1.public["sponsor-logos"].$get).toBeFunction();
    expectTypeOf(client.api.v1.public.goods.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.goods[":goods_ref"].$get).toBeFunction();
    // 仕様による変更（UCR-110-029）: PR-GK-5 adds the four Karaoke reads to AppType.
    expectTypeOf(client.api.v1.public.karaoke.sales.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.karaoke.days[":date"].buckets.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.karaoke.days[":date"].slots.$get).toBeFunction();
    expectTypeOf(client.api.v1.public.karaoke.slots[":slot_ref"].$get).toBeFunction();
    expectTypeOf(client.api.v1.admin["role-assignments"].$get).toBeFunction();
    // PR-L2-5a: API-ADM-CNT-001 / 002 are part of AppType.
    expectTypeOf(client.api.v1.admin.event.$get).toBeFunction();
    expectTypeOf(client.api.v1.admin.event.$patch).toBeFunction();
    // PR-L2-5b-1: API-ADM-CNT-003 / 004 are part of AppType.
    expectTypeOf(client.api.v1.admin.faqs.$get).toBeFunction();
    expectTypeOf(client.api.v1.admin.faqs[":faq_ref"].$get).toBeFunction();
    // PR-L2-5b-2: API-ADM-CNT-005 and API-ADM-CNT-006 are part of AppType.
    expectTypeOf(client.api.v1.admin.faqs.$post).toBeFunction();
    expectTypeOf(client.api.v1.admin.faqs[":faq_ref"].$patch).toBeFunction();
    // PR-L2-5b-3: API-ADM-CNT-007, API-ADM-CNT-008 and API-ADM-CNT-015 are part of AppType.
    expectTypeOf(client.api.v1.admin.faqs[":faq_ref"].publish.$post).toBeFunction();
    expectTypeOf(client.api.v1.admin.faqs[":faq_ref"].archive.$post).toBeFunction();
    expectTypeOf(client.api.v1.admin.faqs[":faq_ref"]["restore-draft"].$post).toBeFunction();
    // PR-L2-4b: API-ADM-ROL-002 and API-ADM-ROL-003 are part of AppType.
    expectTypeOf(client.api.v1.admin["role-assignments"].$post).toBeFunction();
    expectTypeOf(
      client.api.v1.admin["role-assignments"][":role_assignment_ref"].deactivate.$post,
    ).toBeFunction();
    // PR-L2-6: API-ADM-ENT-SALES-001, 002 and 003 are part of AppType.
    expectTypeOf(client.api.v1.admin["entry-offerings"].$get).toBeFunction();
    expectTypeOf(client.api.v1.admin["entry-offerings"][":offering_ref"].$get).toBeFunction();
    expectTypeOf(client.api.v1.admin["entry-offerings"][":offering_ref"].$patch).toBeFunction();
    // PR-L2-5d-1: API-ADM-CNT-017 and API-ADM-CNT-018 are part of AppType.
    expectTypeOf(client.api.v1.admin["sponsor-logos"].$get).toBeFunction();
    expectTypeOf(client.api.v1.admin["sponsor-logos"][":logo_ref"].$get).toBeFunction();
    // PR-L2-5d-2: API-ADM-CNT-019 and API-ADM-CNT-020 are part of AppType.
    expectTypeOf(client.api.v1.admin["sponsor-logos"].$post).toBeFunction();
    expectTypeOf(client.api.v1.admin["sponsor-logos"][":logo_ref"].$patch).toBeFunction();
    // PR-L2-5d-3: API-ADM-CNT-021 is part of AppType.
    expectTypeOf(
      client.api.v1.admin["sponsor-logos"][":logo_ref"].publication.$post,
    ).toBeFunction();
    // PR-L2-5c-1: API-ADM-CNT-009 and API-ADM-CNT-010 are part of AppType.
    expectTypeOf(client.api.v1.admin.announcements.$get).toBeFunction();
    expectTypeOf(client.api.v1.admin.announcements[":announcement_ref"].$get).toBeFunction();
    // PR-L2-5c-2: API-ADM-CNT-011 and API-ADM-CNT-012 are part of AppType.
    expectTypeOf(client.api.v1.admin.announcements.$post).toBeFunction();
    expectTypeOf(client.api.v1.admin.announcements[":announcement_ref"].$patch).toBeFunction();
    // PR-L2-5c-3: API-ADM-CNT-013, API-ADM-CNT-014 and API-ADM-CNT-016 are part of AppType.
    expectTypeOf(
      client.api.v1.admin.announcements[":announcement_ref"].publish.$post,
    ).toBeFunction();
    expectTypeOf(
      client.api.v1.admin.announcements[":announcement_ref"].archive.$post,
    ).toBeFunction();
    expectTypeOf(
      client.api.v1.admin.announcements[":announcement_ref"]["restore-draft"].$post,
    ).toBeFunction();
    expectTypeOf(client.api.v1.self.profile.provision.$post).toBeFunction();
    // PR-L1-2b: API-PUR-ELG-001 is part of AppType.
    expectTypeOf(client.api.v1.self.purchases.eligibility.$post).toBeFunction();
    // PR-L1-5b: API-TKT-001 and API-TKT-002 are part of AppType.
    expectTypeOf(client.api.v1.self["entry-tickets"].$get).toBeFunction();
    expectTypeOf(client.api.v1.self["entry-tickets"][":ticket_ref"].$get).toBeFunction();
    // PR-L1-5c: API-TKT-003 is part of AppType.
    expectTypeOf(client.api.v1.self["entry-tickets"][":ticket_ref"].qr.$get).toBeFunction();
  });

  it("createAdminSponsorLogosRpc registers POST on the collection, PATCH on a Logo and POST on its publication beside the two GETs, and no DELETE or PUT (API-ADM-CNT-019, API-ADM-CNT-020, API-ADM-CNT-021, DEV-API-002)", async () => {
    const surface = await import("@off-r39x/api-contract");
    const pass = async (_c: unknown, next: () => Promise<void>) => next();
    const operation = { guard: pass, query: pass, body: pass, param: pass, admission: pass };
    const app = surface.createAdminSponsorLogosRpc({
      requestId: () => REQUEST_ID,
      list: { ...operation, load: async () => ({}) as never },
      detail: { ...operation, load: async () => ({}) as never },
      create: { ...operation, create: async () => ({}) as never },
      update: { ...operation, update: async () => ({}) as never },
      publication: { ...operation, change: async () => ({}) as never },
    });
    expect([...new Set(app.routes.map(({ method, path }) => `${method} ${path}`))].sort()).toEqual([
      "GET /api/v1/admin/sponsor-logos",
      "GET /api/v1/admin/sponsor-logos/:logo_ref",
      "PATCH /api/v1/admin/sponsor-logos/:logo_ref",
      "POST /api/v1/admin/sponsor-logos",
      "POST /api/v1/admin/sponsor-logos/:logo_ref/publication",
    ]);
  });

  it("createSelfEntryTicketsRpc registers only GET on the Entry Ticket collection, item and QR (API-TKT-001, API-TKT-002, API-TKT-003, DEV-API-002)", async () => {
    const surface = await import("@off-r39x/api-contract");
    const pass = async (_c: unknown, next: () => Promise<void>) => next();
    const app = surface.createSelfEntryTicketsRpc({
      requestId: () => REQUEST_ID,
      list: { guard: pass, query: pass, load: async () => ({}) as never },
      detail: { guard: pass, load: async () => ({}) as never },
      qr: { guard: pass, admission: pass, load: async () => ({}) as never },
    });
    expect([...new Set(app.routes.map(({ method, path }) => `${method} ${path}`))].sort()).toEqual([
      "GET /api/v1/self/entry-tickets",
      "GET /api/v1/self/entry-tickets/:ticket_ref",
      "GET /api/v1/self/entry-tickets/:ticket_ref/qr",
    ]);
  });

  it("registers only GET /api/v1/self/principal, GET and PATCH /api/v1/self/profile and POST /api/v1/self/profile/provision (guard, body validator and handler entries)", () => {
    expect(buildApp().routes.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/api/v1/self/principal"],
      ["GET", "/api/v1/self/principal"],
      ["GET", "/api/v1/self/profile"],
      ["GET", "/api/v1/self/profile"],
      ["PATCH", "/api/v1/self/profile"],
      ["PATCH", "/api/v1/self/profile"],
      ["PATCH", "/api/v1/self/profile"],
      ["POST", "/api/v1/self/profile/provision"],
      ["POST", "/api/v1/self/profile/provision"],
      ["POST", "/api/v1/self/profile/provision"],
    ]);
  });

  it("createPublicReadRpc registers only GET on the twelve public read paths (guard, query validator and handler entries each), API-PUB-001..005 and 012, then the Goods 010 and 011, then the Karaoke 006..009 (UCR-110-029)", () => {
    const entries = buildPublicReadApp().routes.map(({ method, path }) => [method, path]);
    expect(entries).toEqual(
      [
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
    );
  });

  it.each(PUBLIC_READ_PATHS)(
    "createPublicReadRpc answers GET %s with the data/meta envelope built from the injected loader",
    async (path, data) => {
      const response = await buildPublicReadApp().request(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: data(), meta: { request_id: REQUEST_ID } });
    },
  );

  it.each(PUBLIC_READ_PATHS)(
    "createPublicReadRpc does not register other methods on %s (404 from the builder alone)",
    async (path) => {
      const app = buildPublicReadApp();
      expect((await app.request(path)).status, `GET ${path}`).toBe(200);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"])
        expect((await app.request(path, { method })).status, `${method} ${path}`).toBe(404);
    },
  );

  it.each(PUBLIC_READ_PATHS)(
    "createPublicReadRpc validates the whole success envelope: a request_id that is not a canonical UUID fails %s closed (500, no data)",
    async (path) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        for (const id of ["not-a-request-id", NIL_UUID, MAX_UUID, ""]) {
          const response = await buildPublicReadApp(() => id).request(path);
          expect(response.status, id).toBe(500);
          expect(await response.text(), id).toBe("Internal Server Error");
        }
      } finally {
        logged.mockRestore();
      }
    },
  );

  // PR-L1-2b: createSelfOrdersRpc (TC-DEV-API-002-001). The builder holds the route declaration and the response
  // schema; the guard, the body validator and the loader are injected (DEV-API-001 / 002 / 003).
  const ELIGIBILITY_ITEM = {
    kind: "ENTRY",
    target_ref: PROFILE_REF,
    purchasable: false,
    reasons: ["SALES_STOPPED"],
    max_purchasable_quantity: 0,
  };
  function buildSelfOrdersApp(
    items: () => unknown = () => [ELIGIBILITY_ITEM],
    requestId: () => string = () => REQUEST_ID,
  ) {
    const pass = async (_c: Context<Env>, next: () => Promise<void>) => {
      await next();
    };
    return createSelfOrdersRpc<Env>({
      requestId: (_c: Context<Env>) => requestId(),
      eligibility: {
        guard: pass,
        body: pass,
        load: async (_c: Context<Env>) => ({ items: items() }) as never,
      },
    });
  }

  it("createSelfOrdersRpc registers only POST /api/v1/self/purchases/eligibility (guard, body validator and handler entries)", () => {
    expect(buildSelfOrdersApp().routes.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/api/v1/self/purchases/eligibility"],
      ["POST", "/api/v1/self/purchases/eligibility"],
      ["POST", "/api/v1/self/purchases/eligibility"],
    ]);
  });

  it("createSelfOrdersRpc answers POST with the data/meta envelope built from the injected loader, and no other method or path", async () => {
    const app = buildSelfOrdersApp();
    const response = await app.request("/api/v1/self/purchases/eligibility", { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { items: [ELIGIBILITY_ITEM] },
      meta: { request_id: REQUEST_ID },
    });
    for (const method of ["GET", "PUT", "PATCH", "DELETE"])
      expect(
        (await app.request("/api/v1/self/purchases/eligibility", { method })).status,
        method,
      ).toBe(404);
    expect((await app.request("/api/v1/self/purchases/entry", { method: "POST" })).status).toBe(
      404,
    );
  });

  it("createSelfOrdersRpc validates the whole success envelope: an off-contract item or request_id fails closed (500, no data)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const bad: [string, ReturnType<typeof buildSelfOrdersApp>][] = [
        ["an extra key", buildSelfOrdersApp(() => [{ ...ELIGIBILITY_ITEM, held_quantity: 1 }])],
        [
          "an unordered reason list",
          buildSelfOrdersApp(() => [
            { ...ELIGIBILITY_ITEM, reasons: ["SOLD_OUT", "SALES_STOPPED"] },
          ]),
        ],
        [
          "a purchasable item with a reason",
          buildSelfOrdersApp(() => [{ ...ELIGIBILITY_ITEM, purchasable: true }]),
        ],
        ["no item", buildSelfOrdersApp(() => [])],
        [
          "a request_id that is not a UUID",
          buildSelfOrdersApp(undefined, () => "not-a-request-id"),
        ],
        ["the nil request_id", buildSelfOrdersApp(undefined, () => NIL_UUID)],
      ];
      for (const [label, app] of bad) {
        const response = await app.request("/api/v1/self/purchases/eligibility", {
          method: "POST",
        });
        expect(response.status, label).toBe(500);
        expect(await response.text(), label).toBe("Internal Server Error");
      }
    } finally {
      logged.mockRestore();
    }
  });

  it("answers GET and PATCH /api/v1/self/profile with the data/meta envelope built from the injected profile", async () => {
    const app = buildApp();
    for (const method of ["GET", "PATCH"]) {
      const response = await app.request("/api/v1/self/profile", { method });
      expect(response.status, method).toBe(200);
      expect(await response.json(), method).toEqual({
        data: PROFILE,
        meta: { request_id: REQUEST_ID },
      });
    }
  });

  it("rejects a profile with an extra key or a non-millisecond updated_at through the strict schema (500, no body detail)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const bad of [
        { ...PROFILE, auth_subject: "synthetic-subject" },
        { ...PROFILE, updated_at: "2026-11-19T00:00:00Z" },
      ]) {
        const app = buildApp(undefined, () => bad as CurrentProfile);
        for (const method of ["GET", "PATCH"]) {
          const response = await app.request("/api/v1/self/profile", { method });
          expect(response.status, method).toBe(500);
          expect(await response.text(), method).toBe("Internal Server Error");
        }
      }
    } finally {
      logged.mockRestore();
    }
  });

  it("answers POST /api/v1/self/profile/provision with 201 for a created and 200 for an existing profile, in the data/meta envelope", async () => {
    for (const [created, status] of [
      [true, 201],
      [false, 200],
    ] as const) {
      const pass = async (_c: Context<Env>, next: () => Promise<void>) => {
        await next();
      };
      const app = createPublicRpc<Env>({
        guard: pass,
        principal: (_c: Context<Env>) => principal,
        requestId: (_c: Context<Env>) => REQUEST_ID,
        profileRead: { guard: pass, load: async (_c: Context<Env>) => PROFILE },
        profileUpdate: { guard: pass, body: pass, save: async (_c: Context<Env>) => PROFILE },
        profileProvision: {
          guard: pass,
          body: pass,
          provision: async (_c: Context<Env>) => ({ created, profile: PROFILE }),
        },
      });
      const response = await app.request("/api/v1/self/profile/provision", { method: "POST" });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ data: PROFILE, meta: { request_id: REQUEST_ID } });
    }
  });

  it("answers GET /api/v1/self/principal with the data/meta envelope", async () => {
    const response = await buildApp().request("/api/v1/self/principal");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: {
        profile_ref: PROFILE_REF,
        capabilities: ["capability.synthetic"],
        has_staff_role: false,
        has_administrator_role: true,
      },
      meta: { request_id: REQUEST_ID },
    });
  });

  it("does not register other methods or paths", async () => {
    const app = buildApp();
    expect((await app.request("/api/v1/self/principal", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/v1/self/profile", { method: "POST" })).status).toBe(404);
    expect((await app.request("/api/v1/self/profile", { method: "PUT" })).status).toBe(404);
    expect((await app.request("/api/v1/self/profile/provision")).status).toBe(404);
    expect((await app.request("/api/v1/self/profile/provision", { method: "PATCH" })).status).toBe(
      404,
    );
    expect((await app.request("/api/v1/other")).status).toBe(404);
  });

  it("rejects a principal with an extra key through the strict schema (500, no body detail)", async () => {
    // Hono's default onError logs the ZodError; silence it, the status/body are what is pinned.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = buildApp(
        () => ({ ...principal, auth_subject: "synthetic-subject" }) as PrincipalNavigation,
      );
      const response = await app.request("/api/v1/self/principal");
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
    } finally {
      logged.mockRestore();
    }
  });

  // PR #66 round 6: every route validates the whole success envelope with successSchema (SPEC-110
  // section 19), meta.request_id included, so the builder cannot answer 200 with an off-contract meta.
  it.each([
    ["not a UUID", "not-a-request-id"],
    ["an upper-case UUID", REQUEST_ID.toUpperCase().replace("0000-4000", "ABCD-4000")],
    ["empty", ""],
    // PR #71 review: SPEC-110 section 17's canonical UUID excludes nil and max (z.uuid() accepts both).
    ["the nil UUID", NIL_UUID],
    ["the max UUID", MAX_UUID],
  ])("a request_id that is %s fails every route closed (500, no data)", async (_label, id) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = buildApp(undefined, undefined, () => id);
      for (const [method, path] of [
        ["GET", "/api/v1/self/principal"],
        ["GET", "/api/v1/self/profile"],
        ["PATCH", "/api/v1/self/profile"],
        // PR-L2-1b: API-AUTH-003 sends its envelope through the same check.
        ["POST", "/api/v1/self/profile/provision"],
      ] as const) {
        const response = await app.request(path, { method });
        expect(response.status, `${method} ${path}`).toBe(500);
        const text = await response.text();
        expect(text, `${method} ${path}`).toBe("Internal Server Error");
        expect(text).not.toContain(PROFILE_REF);
      }
    } finally {
      logged.mockRestore();
    }
  });

  // SPEC-110 section 9: a Public Reference is returned as a lower-case canonical UUID. An upper- or
  // mixed-case value from the store is a producer defect and is never sent.
  it.each([
    ["upper case", PROFILE_REF.toUpperCase().replace(/^0{8}/, "ABCDEF00")],
    ["mixed case", "abcdef00-0000-4000-8000-00000000000A"],
    ["nil UUID", NIL_UUID],
    ["max UUID", MAX_UUID],
  ])(
    "a %s profile_ref fails the profile and principal routes closed (500)",
    async (_label, ref) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const app = buildApp(
          () => ({ ...principal, profile_ref: ref }),
          () => ({ ...PROFILE, profile_ref: ref }),
        );
        for (const [method, path] of [
          ["GET", "/api/v1/self/principal"],
          ["GET", "/api/v1/self/profile"],
          ["PATCH", "/api/v1/self/profile"],
          // PR-L2-1b: API-AUTH-003 sends its envelope through the same check.
          ["POST", "/api/v1/self/profile/provision"],
        ] as const) {
          const response = await app.request(path, { method });
          expect(response.status, `${method} ${path}`).toBe(500);
          expect(await response.text(), `${method} ${path}`).not.toContain(ref);
        }
      } finally {
        logged.mockRestore();
      }
    },
  );
});

describe("TC-DEV-API-003-001 error table and envelope schemas", () => {
  it("keeps the 27 error codes of section 21 (WEBHOOK_SIGNATURE_INVALID included since PR #158) with their HTTP statuses in order", () => {
    expect(Object.entries(errorStatuses)).toEqual(EXPECTED_ERROR_STATUSES);
    expect(errorStatuses.METHOD_NOT_ALLOWED).toBe(405);
    expect(errorStatuses.UNSUPPORTED_MEDIA_TYPE).toBe(415);
    expect(errorStatuses.RATE_LIMIT_EXCEEDED).toBe(429);
    expect(errorStatuses.STRIPE_TEMPORARY_FAILURE).toBe(424);
  });

  // S0-3a: errorSchema.error is a discriminated union on `code` (SPEC-110 section 16), one variant per
  // code. The code list is read from each variant's literal discriminator, in variant order.
  function variantCodes(): string[] {
    return errorSchema.shape.error.options.map((variant) => variant.shape.code.value);
  }

  it("derives the errorSchema variants from the same ordered list", () => {
    expect(variantCodes()).toEqual(EXPECTED_ERROR_STATUSES.map(([code]) => code));
    expect(variantCodes()).toEqual(Object.keys(errorStatuses));
  });

  const errorCases: [string, Record<string, unknown>, ParseSummary][] = [
    ["METHOD_NOT_ALLOWED envelope", errorEnvelope(), { success: true, data: errorEnvelope() }],
    [
      "UNSUPPORTED_MEDIA_TYPE envelope",
      errorEnvelope({ code: "UNSUPPORTED_MEDIA_TYPE" }),
      { success: true, data: errorEnvelope({ code: "UNSUPPORTED_MEDIA_TYPE" }) },
    ],
    [
      "unknown code",
      errorEnvelope({ code: "NOT_A_CODE" }),
      // S0-3a: discriminated union change. Zod 4 reports "no matching discriminator" as an
      // invalid_union issue at the discriminator path instead of the enum's invalid_value.
      { success: false, issues: [["invalid_union", ["error", "code"]]] },
    ],
    [
      "extra key in error",
      errorEnvelope({ extra: 1 }),
      { success: false, issues: [["unrecognized_keys", ["error"]]] },
    ],
    [
      "extra key at top level",
      errorEnvelope({}, { extra: 1 }),
      { success: false, issues: [["unrecognized_keys", []]] },
    ],
    [
      "non-null details",
      errorEnvelope({ details: {} }),
      { success: false, issues: [["invalid_type", ["error", "details"]]] },
    ],
    [
      "request_id that is not a UUID",
      errorEnvelope({ request_id: "not-a-uuid" }),
      { success: false, issues: [["invalid_format", ["error", "request_id"]]] },
    ],
    [
      "request_id that is the nil UUID (SPEC-110 section 17)",
      errorEnvelope({ request_id: NIL_UUID }),
      { success: false, issues: [["invalid_format", ["error", "request_id"]]] },
    ],
    [
      "request_id that is the max UUID (SPEC-110 section 17)",
      errorEnvelope({ request_id: MAX_UUID }),
      { success: false, issues: [["invalid_format", ["error", "request_id"]]] },
    ],
    [
      "missing retryable",
      {
        error: {
          code: "METHOD_NOT_ALLOWED",
          message: "synthetic message",
          request_id: REQUEST_ID,
          details: null,
        },
      },
      // S0-3a: discriminated union change. METHOD_NOT_ALLOWED fixes retryable to the literal false
      // (SPEC-110 section 21), so a missing value is an invalid_value, not the boolean's invalid_type.
      { success: false, issues: [["invalid_value", ["error", "retryable"]]] },
    ],
  ];

  it.each(errorCases)("errorSchema: %s", (_label, input, expected) => {
    expect(summarize(errorSchema.safeParse(input))).toEqual(expected);
  });

  const successCases: [string, Record<string, unknown>, ParseSummary][] = [
    ["valid envelope", successEnvelope(), { success: true, data: successEnvelope() }],
    [
      "extra key in meta",
      successEnvelope({ meta: { request_id: REQUEST_ID, extra: 1 } }),
      { success: false, issues: [["unrecognized_keys", ["meta"]]] },
    ],
    [
      "missing meta",
      { data: { name: "synthetic" } },
      { success: false, issues: [["invalid_type", ["meta"]]] },
    ],
    [
      "meta.request_id that is not a UUID",
      successEnvelope({ meta: { request_id: "not-a-uuid" } }),
      { success: false, issues: [["invalid_format", ["meta", "request_id"]]] },
    ],
    [
      "meta.request_id that is the nil UUID (SPEC-110 section 17)",
      successEnvelope({ meta: { request_id: NIL_UUID } }),
      { success: false, issues: [["invalid_format", ["meta", "request_id"]]] },
    ],
    [
      "meta.request_id that is the max UUID (SPEC-110 section 17)",
      successEnvelope({ meta: { request_id: MAX_UUID } }),
      { success: false, issues: [["invalid_format", ["meta", "request_id"]]] },
    ],
    [
      "meta.request_id with version digit 0 (SPEC-110 section 17)",
      successEnvelope({ meta: { request_id: "00000000-0000-0000-8000-000000000002" } }),
      { success: false, issues: [["invalid_format", ["meta", "request_id"]]] },
    ],
    [
      "meta.request_id with variant digit c (SPEC-110 section 17)",
      successEnvelope({ meta: { request_id: "00000000-0000-4000-c000-000000000002" } }),
      { success: false, issues: [["invalid_format", ["meta", "request_id"]]] },
    ],
    [
      "data that does not match the inner schema",
      successEnvelope({ data: { name: 1 } }),
      { success: false, issues: [["invalid_type", ["data", "name"]]] },
    ],
    [
      "extra key at top level",
      successEnvelope({ extra: 1 }),
      { success: false, issues: [["unrecognized_keys", []]] },
    ],
  ];

  it.each(successCases)("successSchema: %s", (_label, input, expected) => {
    const schema = successSchema(z.strictObject({ name: z.string() }));
    expect(summarize(schema.safeParse(input))).toEqual(expected);
  });

  it("successSchema is a factory: independently built schemas agree", () => {
    const first = successSchema(z.strictObject({ name: z.string() }));
    const second = successSchema(z.strictObject({ name: z.string() }));
    expect(first).not.toBe(second);
    for (const [, input, expected] of successCases) {
      expect(summarize(first.safeParse(input))).toEqual(expected);
      expect(summarize(second.safeParse(input))).toEqual(expected);
    }
  });

  const principalCases: [string, Record<string, unknown>, ParseSummary][] = [
    ["valid principal", { ...principal }, { success: true, data: { ...principal } }],
    [
      "extra key auth_subject",
      { ...principal, auth_subject: "synthetic-subject" },
      { success: false, issues: [["unrecognized_keys", []]] },
    ],
    [
      "profile_ref that is not a UUID",
      { ...principal, profile_ref: "not-a-uuid" },
      { success: false, issues: [["invalid_format", ["profile_ref"]]] },
    ],
    [
      "profile_ref in upper case (SPEC-110 section 9: lower-case canonical UUID)",
      { ...principal, profile_ref: "ABCDEF00-0000-4000-8000-000000000001" },
      { success: false, issues: [["invalid_format", ["profile_ref"]]] },
    ],
    [
      "profile_ref that is the nil UUID (SPEC-110 section 17: not a canonical UUID)",
      { ...principal, profile_ref: NIL_UUID },
      { success: false, issues: [["invalid_format", ["profile_ref"]]] },
    ],
    [
      "profile_ref that is the max UUID (SPEC-110 section 17: not a canonical UUID)",
      { ...principal, profile_ref: MAX_UUID },
      { success: false, issues: [["invalid_format", ["profile_ref"]]] },
    ],
    [
      "capabilities that is not an array",
      { ...principal, capabilities: "capability.synthetic" },
      { success: false, issues: [["invalid_type", ["capabilities"]]] },
    ],
  ];

  it.each(principalCases)("principalNavigationSchema: %s", (_label, input, expected) => {
    expect(summarize(principalNavigationSchema.safeParse(input))).toEqual(expected);
  });
});
