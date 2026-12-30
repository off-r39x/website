// SPEC-110 §6 / §14 / §47.1 / §48.3.13: Administrator Sponsor Logo management: API-ADM-CNT-017 (the list), 018 (the detail),
// 019 (the create), 020 (the edit) and 021 (the publication command). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser
// RPC type is declared through @off-r39x/api-contract (DEV-API-002). The guard is the shared one of the public content
// administration (middleware/public-content-guard.ts): dependencies, the resource prerequisite, token, Principal, Email, then
// `public_content.manage`; only a missing Capability is audited, and a 400 / 404 after the guard writes nothing.
import { randomUUID } from "node:crypto";
import {
  adminSponsorLogoDetailSchema,
  adminSponsorLogoListResponseSchema,
  createAdminSponsorLogosRpc,
  sponsorLogoCreateRequestSchema,
  sponsorLogoListQuerySchema,
  sponsorLogoPublicationRequestSchema,
  sponsorLogoRefParamSchema,
  sponsorLogoUpdateRequestSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import {
  auditWriteFailed,
  createPublicContentGuard,
  type PublicContentOperationId,
} from "../middleware/public-content-guard.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import {
  type AppRateLimit,
  type PrincipalRateLimitHooks,
  requireResourceRateLimit,
} from "../rate-limit.ts";
import {
  type CapabilityDenialStore,
  changeSponsorLogoPublication,
  createSponsorLogo,
  listSponsorLogos,
  readSponsorLogo,
  type SponsorLogoAdminStore,
  type SponsorLogoMutationResult,
  sponsorLogoDetailOf,
  updateSponsorLogo,
} from "../services/index.ts";

// API-ADM-CNT-017 (SPEC-110 §48.3.13): the one sort key is the integer `sort_order`; the Public Reference breaks ties. The
// cursor is bound to the Operation and the normalized `state` filter (API-QRY-005); there is no per-owner scope.
const sponsorLogoCursor = defineListCursor({
  operationId: "API-ADM-CNT-017",
  keys: z.tuple([z.number().int().min(0).max(2147483647)]),
});

export interface AdminSponsorLogosRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-CNT-017 to 021. Absent => the routes fail closed (503). */
    readonly sponsorLogos?: SponsorLogoAdminStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** SPEC-160 §36 / §42: counts an Audit Event that could not be written (r39x_audit_write_failures_total). */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
    /** API-ADM-CNT-017. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    /** API-ADM-CNT-019 to 021. Absent => they fail closed (503). */
    readonly rateLimit?: AppRateLimit | undefined;
    /** SEC-WEB-026 / SPEC-180 §13.2. Absent (an invalid setting) => a request that needs the origin check is a 503. */
    readonly sponsorImageOrigins?: readonly string[] | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * API-ADM-CNT-017 to API-ADM-CNT-021. The reads' order: the dependencies and, for the list, its cursor key (503, before the Principal
 * store), token, Principal, Email, `public_content.manage`, then the query or the path (400), the cursor (400, never the first
 * page) and the read (404 for an unknown reference, 503 for a temporary database failure, never an empty list in its place).
 * Nothing is written. Both Operations answer 500 when there are two or more Events and when the response does not match its
 * response schema (API-ADM-READ-004).
 *
 * The mutations (SPEC-110 §47.1 "Ordering"): the dependencies and the rate limit (503), token, Principal, Email,
 * `public_content.manage`, then the query, the body and the path (400, nothing counted or read), Stage 3 (020 and 021 per
 * `logo_ref`, one counter;
 * 019 has no resource rule), the Idempotency-Key (400, after Stage 3 as in API-ADM-ROL-002 and API-ADM-CNT-002: the project
 * owner's decision of 2026-12-29) and the store. An Audit Event that could not be written is logged and counted
 * once, then answered 503 when temporary and 500 otherwise (SPEC-160 §36.1, §42).
 */
export function createAdminSponsorLogosRoutes(dependencies: AdminSponsorLogosRouteDependencies) {
  const { principalHooks } = dependencies;
  const {
    auth,
    sponsorLogos,
    capabilityDenials,
    listCursorKey,
    auditWriteFailures,
    rateLimit,
    sponsorImageOrigins,
  } = dependencies.app;
  const guardOf = createPublicContentGuard({
    auth,
    principalHooks,
    capabilityDenials,
    auditWriteFailures,
  });
  const requireStore = (): SponsorLogoAdminStore => {
    if (!sponsorLogos) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return sponsorLogos;
  };
  const requireRateLimit = (): AppRateLimit => {
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return rateLimit;
  };
  const mutationReady = () => {
    requireStore();
    requireRateLimit();
  };
  // validateJson stored the parsed (trimmed) body; parsing it again gives the same values with their type.
  const createBodyOf = (c: Context<ApiEnvironment>) =>
    sponsorLogoCreateRequestSchema.parse(c.get("validatedJson"));
  const updateBodyOf = (c: Context<ApiEnvironment>) =>
    sponsorLogoUpdateRequestSchema.parse(c.get("validatedJson"));
  const publicationBodyOf = (c: Context<ApiEnvironment>) =>
    sponsorLogoPublicationRequestSchema.parse(c.get("validatedJson"));
  /** The claim, the Actor and the Audit references the transaction of a mutation needs. */
  const mutationOf = (c: Context<ApiEnvironment>, operationId: PublicContentOperationId) => {
    const transport = c.get("transportIdempotency");
    if (transport?.operationId !== operationId) throw new ApiFailure("INTERNAL_ERROR");
    const actorProfileRef = c.get("principal").profileRef;
    return {
      claim: {
        principalProfileRef: transport.principalProfileRef,
        operationId: transport.operationId,
        keyDigest: transport.keyDigest,
        requestDigest: transport.requestDigest,
      },
      actorProfileRef,
      audit: {
        requestId: c.get("requestId"),
        operationExecutionId: c.get("operationExecutionId") ?? randomUUID(),
      },
    };
  };
  const answerOf = (
    c: Context<ApiEnvironment>,
    result: SponsorLogoMutationResult,
    operationId: PublicContentOperationId,
  ) => {
    switch (result.kind) {
      case "success": {
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = adminSponsorLogoDetailSchema.safeParse(sponsorLogoDetailOf(result.data));
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return { created: result.status === 201, data: parsed.data };
      }
      case "rejected":
      case "temporary":
        throw new ApiFailure(result.code);
      case "commit_unknown":
        // Never a success; the same key's replay settles it.
        throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
      case "audit_write_failed":
        auditWriteFailed(c, result.failure, operationId, auditWriteFailures);
        throw new ApiFailure(
          result.failure === "temporary" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
        );
      case "multiple_events":
      case "stored_value_invalid":
        throw new ApiFailure("INTERNAL_ERROR");
    }
  };
  // These Operations read no query (an empty strict query): any parameter is a 400.
  const refuseQuery = (c: Context<ApiEnvironment>): void => {
    if (!new URL(c.req.url).searchParams.keys().next().done)
      throw new ApiFailure("VALIDATION_FAILED");
  };
  // The query, then the path: of 018, 020 and 021.
  const logoParam: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    refuseQuery(c);
    refOf(c);
    await next();
  };
  const listQuery = validateQuery(sponsorLogoListQuerySchema);
  return createAdminSponsorLogosRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: guardOf("API-ADM-CNT-017", {
        ready: () => {
          requireStore();
          requireListCursorKey(listCursorKey);
        },
      }),
      query: listQuery,
      load: async (c) => {
        const store = requireStore();
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        const binding = listCursorBinding(query);
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(sponsorLogoCursor, key, query);
        const sortOrder = position?.keys[0];
        if (position && typeof sortOrder !== "number") throw new ApiFailure("VALIDATION_FAILED");
        const result = await listSponsorLogos(store, {
          filter: { state: query.state },
          after:
            position && typeof sortOrder === "number"
              ? { sortOrder, logoRef: position.publicRef }
              : undefined,
          limit: query.limit,
        });
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        // Two or more Events (no scope to list) and any other outcome are a producer-side defect, never a guess.
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const { items, next, lookahead } = result.data;
        // The row read only to know there is a next page is a row read from the database too: one the response schema refuses
        // fails the whole list (API-ADM-READ-004 1), never a silent 200 for this page.
        if (lookahead !== null && !adminSponsorLogoDetailSchema.safeParse(lookahead).success)
          throw new ApiFailure("INTERNAL_ERROR");
        // An unencodable position (a sort key of the wrong form) throws: a producer defect, 500.
        const nextCursor = next
          ? sponsorLogoCursor.encode(
              key,
              { keys: [next.sortOrder], publicRef: next.logoRef },
              binding,
            )
          : null;
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = adminSponsorLogoListResponseSchema.safeParse({
          items,
          page: { next_cursor: nextCursor, has_more: nextCursor !== null },
        });
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    detail: {
      guard: guardOf("API-ADM-CNT-018", { ready: requireStore }),
      param: logoParam,
      // Two or more Events, and a row the response schema refuses, are 500 (API-ADM-READ-004).
      load: async (c) => {
        const result = await readSponsorLogo(requireStore(), refOf(c));
        if (result.kind === "temporary" || result.kind === "rejected")
          throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const parsed = adminSponsorLogoDetailSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    create: {
      guard: guardOf("API-ADM-CNT-019", { ready: mutationReady }),
      query: async (c, next) => {
        refuseQuery(c);
        await next();
      },
      body: validateJson(sponsorLogoCreateRequestSchema),
      admission: async (c, next) => {
        await requireResourceRateLimit(requireRateLimit().limiter, () => ({}))(c, async () => {
          await requireTransportIdempotency("API-ADM-CNT-019", () => ({
            params: {},
            query: {},
            body: createBodyOf(c),
          }))(c, next);
        });
      },
      create: async (c) => {
        const mutation = mutationOf(c, "API-ADM-CNT-019");
        const body = createBodyOf(c);
        const result = await createSponsorLogo(requireStore(), sponsorImageOrigins, {
          ...mutation,
          values: {
            displayName: body.display_name,
            imageUrl: body.image_url,
            ...(body.link_url === undefined ? {} : { linkUrl: body.link_url }),
            ...(body.sort_order === undefined ? {} : { sortOrder: body.sort_order }),
          },
        });
        return answerOf(c, result, "API-ADM-CNT-019");
      },
    },
    update: {
      guard: guardOf("API-ADM-CNT-020", {
        ready: mutationReady,
        denialTargetRef: (c) => c.req.param("logo_ref") ?? null,
      }),
      body: validateJson(sponsorLogoUpdateRequestSchema),
      param: logoParam,
      admission: async (c, next) => {
        await requireResourceRateLimit(requireRateLimit().limiter, () => ({ logo_ref: refOf(c) }))(
          c,
          async () => {
            await requireTransportIdempotency("API-ADM-CNT-020", () => ({
              params: { logo_ref: refOf(c) },
              query: {},
              body: updateBodyOf(c),
            }))(c, next);
          },
        );
      },
      update: async (c) => {
        const mutation = mutationOf(c, "API-ADM-CNT-020");
        const body = updateBodyOf(c);
        const result = await updateSponsorLogo(requireStore(), sponsorImageOrigins, {
          ...mutation,
          logoRef: refOf(c),
          changes: {
            ...(body.display_name === undefined ? {} : { displayName: body.display_name }),
            ...(body.image_url === undefined ? {} : { imageUrl: body.image_url }),
            ...(body.link_url === undefined ? {} : { linkUrl: body.link_url }),
            ...(body.sort_order === undefined ? {} : { sortOrder: body.sort_order }),
          },
          expectedUpdatedAt: body.expected_updated_at,
        });
        return answerOf(c, result, "API-ADM-CNT-020").data;
      },
    },
    publication: {
      guard: guardOf("API-ADM-CNT-021", {
        ready: mutationReady,
        denialTargetRef: (c) => c.req.param("logo_ref") ?? null,
      }),
      body: validateJson(sponsorLogoPublicationRequestSchema),
      param: logoParam,
      admission: async (c, next) => {
        await requireResourceRateLimit(requireRateLimit().limiter, () => ({ logo_ref: refOf(c) }))(
          c,
          async () => {
            await requireTransportIdempotency("API-ADM-CNT-021", () => ({
              params: { logo_ref: refOf(c) },
              query: {},
              body: publicationBodyOf(c),
            }))(c, next);
          },
        );
      },
      change: async (c) => {
        const mutation = mutationOf(c, "API-ADM-CNT-021");
        const body = publicationBodyOf(c);
        const result = await changeSponsorLogoPublication(requireStore(), sponsorImageOrigins, {
          ...mutation,
          logoRef: refOf(c),
          action: body.action,
          expectedUpdatedAt: body.expected_updated_at,
        });
        return answerOf(c, result, "API-ADM-CNT-021").data;
      },
    },
  });
}

// SPEC-110 §47.1 path `logo_ref` (`publicRefInput`): a UUID of any letter case, lower-cased; anything else is a 400.
function refOf(c: Context<ApiEnvironment>): string {
  const parsed = sponsorLogoRefParamSchema.safeParse(c.req.param("logo_ref"));
  if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
  return parsed.data;
}
