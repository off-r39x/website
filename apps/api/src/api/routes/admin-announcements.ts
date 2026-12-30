// SPEC-110 §46 / §46.1: the Administrator's Announcement Operations: API-ADM-CNT-009 (the list), API-ADM-CNT-010 (one
// Announcement), API-ADM-CNT-011 (create), API-ADM-CNT-012 (update), API-ADM-CNT-013 (publish), API-ADM-CNT-014 (archive) and
// API-ADM-CNT-016 (restore-draft). Only the last three change the state; no route deletes. A route added here must also be
// registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is declared through @off-r39x/api-contract
// (DEV-API-002).
import { randomUUID } from "node:crypto";
import {
  adminAnnouncementCreateRequestSchema,
  adminAnnouncementDetailSchema,
  adminAnnouncementListItemSchema,
  adminAnnouncementListQuerySchema,
  adminAnnouncementUpdateRequestSchema,
  announcementRefParamSchema,
  createAdminAnnouncementsRpc,
  publicationCommandRequestSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
import type { Context, Next } from "hono";
import { z } from "zod";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireTransportIdempotency } from "../middleware/idempotency.ts";
import { validateJson } from "../middleware/json.ts";
import { auditWriteFailed, createPublicContentGuard } from "../middleware/public-content-guard.ts";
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
  type AdminAnnouncementMutationResult,
  type AdminAnnouncementPublicationCommand,
  type AnnouncementAdminStore,
  type CapabilityDenialStore,
  changeAdminAnnouncementPublication,
  createAdminAnnouncement,
  listAdminAnnouncements,
  readAdminAnnouncement,
  updateAdminAnnouncement,
} from "../services/index.ts";

// API-ADM-CNT-009: the one sort key is `published_at` to the microsecond (UTC), or null for a never published row.
const MICROSECOND_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const announcementCursor = defineListCursor({
  operationId: "API-ADM-CNT-009",
  keys: z.tuple([z.string().regex(MICROSECOND_UTC).nullable()]),
});

type MutationOperationId =
  | "API-ADM-CNT-011"
  | "API-ADM-CNT-012"
  | "API-ADM-CNT-013"
  | "API-ADM-CNT-014"
  | "API-ADM-CNT-016";

// The key schema above guarantees a string or null; the check narrows the type the cursor codec widens to a scalar.
function sortKeyOf(keys: readonly unknown[]): string | null {
  const [key] = keys;
  if (key !== null && typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

export interface AdminAnnouncementsRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-CNT-011 to 014 and 016: Stage 3. Absent => the mutations fail closed (503). */
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-ADM-CNT-009 to 014 and 016. Absent => the routes fail closed (503). */
    readonly announcementAdmin?: AnnouncementAdminStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** SPEC-160 §36 / §42: counts an Audit Event that could not be written. Absent => not counted. */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
    /** API-ADM-CNT-009. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

/**
 * SPEC-110 §46 / §46.1. A mutation: the guard (503, token, Principal, Email, `public_content.manage`), the body (415 / 400),
 * [update and commands: the path reference (400)], Stage 3 (on `announcement_ref`; a create has no resource reference), the
 * Idempotency-Key and the store. An Audit Event that cannot be written is logged and counted once and the answer stays what
 * the failure gives (503 or 500).
 *
 * The reads. Order: the dependencies and the cursor key (503), token, Principal, Email, `public_content.manage`, then
 * the query or the path reference (400) and the read. A row that does not match the response schema, and two or more Events, are
 * 500 `INTERNAL_ERROR` with no detail of the row (API-ADM-READ-004); nothing is written and no Audit Event is made for it. The
 * list answers as a whole: one refused row fails it, the look-ahead row past the page included, and every row read is checked
 * before a cursor is built.
 */
export function createAdminAnnouncementsRoutes(dependencies: AdminAnnouncementsRouteDependencies) {
  const { principalHooks } = dependencies;
  const {
    auth,
    rateLimit,
    announcementAdmin,
    capabilityDenials,
    auditWriteFailures,
    listCursorKey,
  } = dependencies.app;
  const guard = createPublicContentGuard({
    auth,
    principalHooks,
    capabilityDenials,
    auditWriteFailures,
  });
  const storeOf = (): AnnouncementAdminStore => {
    if (!announcementAdmin) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return announcementAdmin;
  };
  const listQuery = validateQuery(adminAnnouncementListQuerySchema);
  const mutationReady = () => {
    storeOf();
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
  };
  const stageThree = (referencesOf: () => { announcement_ref?: string }) => {
    // The guard already answered 503 without a limiter, so this is unreachable in a wired app.
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return requireResourceRateLimit(rateLimit.limiter, referencesOf);
  };
  const createBodyOf = (c: Context<ApiEnvironment>) =>
    adminAnnouncementCreateRequestSchema.parse(c.get("validatedJson"));
  const updateBodyOf = (c: Context<ApiEnvironment>) =>
    adminAnnouncementUpdateRequestSchema.parse(c.get("validatedJson"));
  const referenceOf = (c: Context<ApiEnvironment>): string => {
    const parsed = announcementRefParamSchema.safeParse(c.req.param("announcement_ref"));
    if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
    return parsed.data;
  };
  const commandBodyOf = (c: Context<ApiEnvironment>) =>
    publicationCommandRequestSchema.parse(c.get("validatedJson"));
  /** The claim and the Actor of a mutation; the Idempotency-Key middleware of the same Operation has run. */
  const contextOf = (c: Context<ApiEnvironment>, operationId: MutationOperationId) => {
    const transport = c.get("transportIdempotency");
    if (transport?.operationId !== operationId) throw new ApiFailure("INTERNAL_ERROR");
    return {
      claim: {
        principalProfileRef: transport.principalProfileRef,
        operationId: transport.operationId,
        keyDigest: transport.keyDigest,
        requestDigest: transport.requestDigest,
      },
      actorProfileRef: c.get("principal").profileRef,
      audit: {
        requestId: c.get("requestId"),
        operationExecutionId: c.get("operationExecutionId") ?? randomUUID(),
      },
    };
  };
  // SPEC-110 §50 / API-ADM-READ-004: a 500 carries no value of the row and writes no Audit Event.
  const answerOf = (
    c: Context<ApiEnvironment>,
    operationId: MutationOperationId,
    result: AdminAnnouncementMutationResult,
  ) => {
    switch (result.kind) {
      case "success": {
        const parsed = adminAnnouncementDetailSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return { created: result.created, data: parsed.data };
      }
      case "not_found":
        throw new ApiFailure("RESOURCE_NOT_FOUND");
      case "state_conflict":
        throw new ApiFailure("STATE_CONFLICT");
      case "reused":
        throw new ApiFailure("IDEMPOTENCY_KEY_REUSED");
      case "unavailable":
      case "commit_unknown":
        // Never a success; the same key's replay settles an unknown COMMIT.
        throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
      case "internal":
      case "stored_value_invalid":
        throw new ApiFailure("INTERNAL_ERROR");
      case "audit_write_failed":
        // SPEC-160 §36.1 / §42: rolled back because the Audit Event could not be written (OBS-ALT-035).
        auditWriteFailed(c, result.failure, operationId, auditWriteFailures);
        throw new ApiFailure(
          result.failure === "temporary" ? "DATABASE_TEMPORARY_FAILURE" : "INTERNAL_ERROR",
        );
    }
  };
  /** API-ADM-CNT-013 / 014 / 016: the chain of the update; a NOOP and a replay are 200 as a transition is. */
  const commandRoute = (
    operationId: "API-ADM-CNT-013" | "API-ADM-CNT-014" | "API-ADM-CNT-016",
    command: AdminAnnouncementPublicationCommand["command"],
  ) => ({
    guard: guard(operationId, {
      ready: mutationReady,
      denialTargetRef: (c) => c.req.param("announcement_ref") ?? null,
    }),
    body: validateJson(publicationCommandRequestSchema),
    param: async (c: Context<ApiEnvironment>, next: Next) => {
      referenceOf(c);
      await next();
    },
    admission: async (c: Context<ApiEnvironment>, next: Next) => {
      const announcementRef = referenceOf(c);
      await stageThree(() => ({ announcement_ref: announcementRef }))(c, async () => {
        await requireTransportIdempotency(operationId, () => ({
          params: { announcement_ref: announcementRef },
          query: {},
          body: commandBodyOf(c),
        }))(c, next);
      });
    },
    command: async (c: Context<ApiEnvironment>) => {
      const context = contextOf(c, operationId);
      const { expected_updated_at: expectedUpdatedAt } = commandBodyOf(c);
      return answerOf(
        c,
        operationId,
        await changeAdminAnnouncementPublication(storeOf(), {
          ...context,
          announcementRef: referenceOf(c),
          command,
          expectedUpdatedAt,
        }),
      ).data;
    },
  });
  return createAdminAnnouncementsRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: guard("API-ADM-CNT-009", {
        ready: () => {
          storeOf();
          requireListCursorKey(listCursorKey);
        },
      }),
      query: listQuery,
      load: async (c) => {
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        const binding = listCursorBinding(query);
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(announcementCursor, key, query);
        const result = await listAdminAnnouncements(storeOf(), {
          state: query.state,
          limit: query.limit,
          after: position && {
            publishedAt: sortKeyOf(position.keys),
            announcementRef: position.publicRef,
          },
        });
        if (result.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "internal") throw new ApiFailure("INTERNAL_ERROR");
        const checked = (item: unknown) => {
          const parsed = adminAnnouncementListItemSchema.safeParse(item);
          if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
          return parsed.data;
        };
        const items = result.items.map(checked);
        // The row past the page was read too (API-ADM-READ-004 item 1): checked, never returned.
        if (result.lookahead !== null) checked(result.lookahead);
        const { next } = result;
        // An unencodable position throws: a producer defect, 500.
        const nextCursor = next
          ? announcementCursor.encode(
              key,
              { keys: [next.publishedAt], publicRef: next.announcementRef },
              binding,
            )
          : null;
        return { items, page: { next_cursor: nextCursor, has_more: nextCursor !== null } };
      },
    },
    detail: {
      guard: guard("API-ADM-CNT-010", {
        ready: () => {
          storeOf();
        },
        denialTargetRef: (c) => c.req.param("announcement_ref") ?? null,
      }),
      load: async (c) => {
        const reference = announcementRefParamSchema.safeParse(c.req.param("announcement_ref"));
        if (!reference.success) throw new ApiFailure("VALIDATION_FAILED");
        const result = await readAdminAnnouncement(storeOf(), reference.data);
        if (result.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
        if (result.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
        if (result.kind === "internal") throw new ApiFailure("INTERNAL_ERROR");
        const parsed = adminAnnouncementDetailSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    create: {
      guard: guard("API-ADM-CNT-011", { ready: mutationReady }),
      body: validateJson(adminAnnouncementCreateRequestSchema),
      admission: async (c, next) => {
        await stageThree(() => ({}))(c, async () => {
          await requireTransportIdempotency("API-ADM-CNT-011", () => ({
            params: {},
            query: {},
            body: createBodyOf(c),
          }))(c, next);
        });
      },
      create: async (c) => {
        const context = contextOf(c, "API-ADM-CNT-011");
        const { title, body } = createBodyOf(c);
        return answerOf(
          c,
          "API-ADM-CNT-011",
          await createAdminAnnouncement(storeOf(), { ...context, title, body }),
        );
      },
    },
    update: {
      guard: guard("API-ADM-CNT-012", {
        ready: mutationReady,
        denialTargetRef: (c) => c.req.param("announcement_ref") ?? null,
      }),
      body: validateJson(adminAnnouncementUpdateRequestSchema),
      param: async (c, next) => {
        referenceOf(c);
        await next();
      },
      admission: async (c, next) => {
        const announcementRef = referenceOf(c);
        await stageThree(() => ({ announcement_ref: announcementRef }))(c, async () => {
          await requireTransportIdempotency("API-ADM-CNT-012", () => ({
            params: { announcement_ref: announcementRef },
            query: {},
            body: updateBodyOf(c),
          }))(c, next);
        });
      },
      update: async (c) => {
        const context = contextOf(c, "API-ADM-CNT-012");
        const { expected_updated_at: expectedUpdatedAt, ...changes } = updateBodyOf(c);
        return answerOf(
          c,
          "API-ADM-CNT-012",
          await updateAdminAnnouncement(storeOf(), {
            ...context,
            announcementRef: referenceOf(c),
            // Only the fields the body holds: an absent key stays absent in the parsed body.
            changes: changes as { title?: string; body?: string },
            expectedUpdatedAt,
          }),
        ).data;
      },
    },
    publish: commandRoute("API-ADM-CNT-013", "publish"),
    archive: commandRoute("API-ADM-CNT-014", "archive"),
    restoreDraft: commandRoute("API-ADM-CNT-016", "restore-draft"),
  });
}
