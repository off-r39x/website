// SPEC-110 §6 / §14 / §47.1 / §48.3.13: Administrator Sponsor Logo management. PR-L2-5d-1 mounts API-ADM-CNT-017 (the list) and
// API-ADM-CNT-018 (the detail). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser
// RPC type is declared through @off-r39x/api-contract (DEV-API-002). The guard is the shared one of the public content
// administration (middleware/public-content-guard.ts): dependencies, the resource prerequisite, token, Principal, Email, then
// `public_content.manage`; only a missing Capability is audited, and a 400 / 404 after the guard writes nothing.
import {
  adminSponsorLogoDetailSchema,
  adminSponsorLogoListResponseSchema,
  createAdminSponsorLogosRpc,
  sponsorLogoListQuerySchema,
  sponsorLogoRefParamSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { createPublicContentGuard } from "../middleware/public-content-guard.ts";
import { validateQuery } from "../middleware/query.ts";
import {
  type CursorKey,
  defineListCursor,
  listCursorBinding,
  readListCursor,
  requireListCursorKey,
} from "../pagination.ts";
import type { PrincipalRateLimitHooks } from "../rate-limit.ts";
import {
  type CapabilityDenialStore,
  listSponsorLogos,
  readSponsorLogo,
  type SponsorLogoAdminStore,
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
    /** API-ADM-CNT-017 / 018. Absent => the routes fail closed (503). */
    readonly sponsorLogos?: SponsorLogoAdminStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** SPEC-160 §36.3: counts a denial Audit that could not be written (r39x_audit_write_failures_total). */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
    /** API-ADM-CNT-017. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * API-ADM-CNT-017 and API-ADM-CNT-018. Order: the dependencies and, for the list, its cursor key (503, before the Principal
 * store), token, Principal, Email, `public_content.manage`, then the query or the path (400), the cursor (400, never the first
 * page) and the read (404 for an unknown reference, 503 for a temporary database failure, never an empty list in its place).
 * Nothing is written. Both Operations answer 500 when there are two or more Events and when the response does not match its
 * response schema (API-ADM-READ-004).
 */
export function createAdminSponsorLogosRoutes(dependencies: AdminSponsorLogosRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, sponsorLogos, capabilityDenials, listCursorKey, auditWriteFailures } =
    dependencies.app;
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
      // The Operation reads no query (an empty strict query): any parameter is a 400, then the path.
      param: async (c, next) => {
        if (!new URL(c.req.url).searchParams.keys().next().done)
          throw new ApiFailure("VALIDATION_FAILED");
        refOf(c);
        await next();
      },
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
  });
}

// SPEC-110 §47.1 path `logo_ref` (`publicRefInput`): a UUID of any letter case, lower-cased; anything else is a 400.
function refOf(c: Context<ApiEnvironment>): string {
  const parsed = sponsorLogoRefParamSchema.safeParse(c.req.param("logo_ref"));
  if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
  return parsed.data;
}
