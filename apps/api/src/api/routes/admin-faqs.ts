// SPEC-110 §6 / §14 / §46 / §46.1: Administrator FAQ management: API-ADM-CNT-003 (the list), API-ADM-CNT-004 (the detail),
// API-ADM-CNT-005 (create), API-ADM-CNT-006 (update), API-ADM-CNT-007 (publish), API-ADM-CNT-008 (archive) and
// API-ADM-CNT-015 (restore-draft). Only the last three change the state; no route deletes. A route added here must also be
// registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is declared through @off-r39x/api-contract
// (DEV-API-002).
import { randomUUID } from "node:crypto";
import {
  adminFaqCreateRequestSchema,
  adminFaqDetailSchema,
  adminFaqListItemSchema,
  adminFaqListResponseSchema,
  adminFaqUpdateRequestSchema,
  createAdminFaqsRpc,
  faqListQuerySchema,
  faqRefParamSchema,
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
  type CapabilityDenialStore,
  changeFaqItemPublication,
  createFaqItem,
  type FaqItemStore,
  type FaqMutationResult,
  type FaqPublicationCommandInput,
  type FaqReadResult,
  listFaqItems,
  readFaqItem,
  updateFaqItem,
} from "../services/index.ts";

// API-ADM-CNT-003: the one sort key is the integer `sort_order`; the Public Reference breaks ties.
const faqListCursor = defineListCursor({
  operationId: "API-ADM-CNT-003",
  keys: z.tuple([z.number().int()]),
});
const faqListItemsSchema = z.array(adminFaqListItemSchema);

type MutationOperationId =
  | "API-ADM-CNT-005"
  | "API-ADM-CNT-006"
  | "API-ADM-CNT-007"
  | "API-ADM-CNT-008"
  | "API-ADM-CNT-015";

export interface AdminFaqsRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-CNT-005 to 008 and 015: Stage 3. Absent => the mutations fail closed (503). */
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-ADM-CNT-003 to 008 and 015. Absent => the routes fail closed (503). */
    readonly faqItems?: FaqItemStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** API-ADM-CNT-003. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    /** SPEC-160 §36 / §42: counts an Audit Event that could not be written. Absent => not counted. */
    readonly auditWriteFailures?: AuditWriteFailureMetrics | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

function dataOf<T>(result: FaqReadResult<T>): T {
  if (result.kind === "success") return result.data;
  if (result.kind === "temporary" || result.kind === "rejected") throw new ApiFailure(result.code);
  throw new ApiFailure("INTERNAL_ERROR");
}

// A stored value the response schema refuses fails the whole answer (API-ADM-READ-004 item 1): nothing is sent, repaired or
// left out, and no stored value reaches the error.
function checked<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
  return parsed.data;
}

/**
 * The reads. Order (SPEC-110 §46.1 item 10, §24): the dependencies (503), token, Principal, Email, `public_content.manage`,
 * then the query and the cursor (400, never the first page) or the path, then the one read. Nothing is written but the Audit
 * of a Capability denial.
 *
 * A mutation: the guard, the body (415 / 400), [update and commands: the path reference (400)], Stage 3 (on `faq_ref`; a
 * create has no resource reference), the Idempotency-Key and the store. An Audit Event that cannot be written is logged and counted once
 * and the answer stays what the failure gives (503 or 500).
 */
export function createAdminFaqsRoutes(dependencies: AdminFaqsRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, rateLimit, faqItems, capabilityDenials, listCursorKey, auditWriteFailures } =
    dependencies.app;
  const guard = createPublicContentGuard({
    auth,
    principalHooks,
    capabilityDenials,
    auditWriteFailures,
  });
  const requireStore = (): FaqItemStore => {
    if (!faqItems) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return faqItems;
  };
  const listQuery = validateQuery(faqListQuerySchema);
  const mutationReady = () => {
    requireStore();
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
  };
  const stageThree = (referencesOf: () => { faq_ref?: string }) => {
    // The guard already answered 503 without a limiter, so this is unreachable in a wired app.
    if (!rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    return requireResourceRateLimit(rateLimit.limiter, referencesOf);
  };
  const createBodyOf = (c: Context<ApiEnvironment>) =>
    adminFaqCreateRequestSchema.parse(c.get("validatedJson"));
  const updateBodyOf = (c: Context<ApiEnvironment>) =>
    adminFaqUpdateRequestSchema.parse(c.get("validatedJson"));
  const referenceOf = (c: Context<ApiEnvironment>): string => {
    const parsed = faqRefParamSchema.safeParse(c.req.param("faq_ref"));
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
    result: FaqMutationResult,
  ) => {
    switch (result.kind) {
      case "success":
        return { created: result.created, data: checked(adminFaqDetailSchema, result.data) };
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
  /** API-ADM-CNT-007 / 008 / 015: the chain of the update; a NOOP and a replay are 200 as a transition is. */
  const commandRoute = (
    operationId: "API-ADM-CNT-007" | "API-ADM-CNT-008" | "API-ADM-CNT-015",
    command: FaqPublicationCommandInput["command"],
  ) => ({
    // No denialTargetRef, as for the update: the denial Audit of the FAQ Operations records no target_ref.
    guard: guard(operationId, { ready: mutationReady }),
    body: validateJson(publicationCommandRequestSchema),
    param: async (c: Context<ApiEnvironment>, next: Next) => {
      referenceOf(c);
      await next();
    },
    admission: async (c: Context<ApiEnvironment>, next: Next) => {
      const faqRef = referenceOf(c);
      await stageThree(() => ({ faq_ref: faqRef }))(c, async () => {
        await requireTransportIdempotency(operationId, () => ({
          params: { faq_ref: faqRef },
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
        await changeFaqItemPublication(requireStore(), {
          ...context,
          faqRef: referenceOf(c),
          command,
          expectedUpdatedAt,
        }),
      ).data;
    },
  });
  return createAdminFaqsRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: guard("API-ADM-CNT-003", {
        ready: () => {
          requireStore();
          requireListCursorKey(listCursorKey);
        },
      }),
      query: listQuery,
      load: async (c) => {
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        // A rejected cursor is a 400 here, before the database: never the first page.
        const position = readListCursor(faqListCursor, key, query);
        const after = position && {
          // The key schema of the cursor guarantees a number; the codec widens it to a scalar.
          sortOrder: Number(position.keys[0]),
          faqRef: position.publicRef,
        };
        const data = dataOf(
          await listFaqItems(requireStore(), {
            filter: { state: query.state },
            after,
            limit: query.limit,
          }),
        );
        // Checked before the cursor is built from the last item.
        const items = checked(faqListItemsSchema, data.items);
        // The row read only to know there is a next page is a row read from the database too: one the response schema refuses
        // fails the whole list (API-ADM-READ-004 item 1), never a silent 200 for this page.
        if (data.lookahead !== null) checked(adminFaqListItemSchema, data.lookahead);
        const last = items.at(-1);
        const nextCursor =
          data.hasMore && last
            ? faqListCursor.encode(
                key,
                { keys: [last.sort_order], publicRef: last.faq_ref },
                listCursorBinding(query),
              )
            : null;
        return checked(adminFaqListResponseSchema, {
          items,
          page: { next_cursor: nextCursor, has_more: nextCursor !== null },
        });
      },
    },
    detail: {
      guard: guard("API-ADM-CNT-004", { ready: requireStore }),
      load: async (c) => {
        const faqRef = faqRefParamSchema.safeParse(c.req.param("faq_ref"));
        if (!faqRef.success) throw new ApiFailure("VALIDATION_FAILED");
        return checked(
          adminFaqDetailSchema,
          dataOf(await readFaqItem(requireStore(), faqRef.data)),
        );
      },
    },
    create: {
      guard: guard("API-ADM-CNT-005", { ready: mutationReady }),
      body: validateJson(adminFaqCreateRequestSchema),
      admission: async (c, next) => {
        await stageThree(() => ({}))(c, async () => {
          await requireTransportIdempotency("API-ADM-CNT-005", () => ({
            params: {},
            query: {},
            body: createBodyOf(c),
          }))(c, next);
        });
      },
      create: async (c) => {
        const context = contextOf(c, "API-ADM-CNT-005");
        const { question, answer } = createBodyOf(c);
        return answerOf(
          c,
          "API-ADM-CNT-005",
          await createFaqItem(requireStore(), { ...context, question, answer }),
        );
      },
    },
    update: {
      // The user's decision of 2026-12-30: the denial Audit records no target_ref, as the FAQ reads do (SPEC-160 §34: a target is
      // not revealed for the Audit alone). The Announcement and Sponsor Logo builders record the path ref instead.
      guard: guard("API-ADM-CNT-006", { ready: mutationReady }),
      body: validateJson(adminFaqUpdateRequestSchema),
      param: async (c, next) => {
        referenceOf(c);
        await next();
      },
      admission: async (c, next) => {
        const faqRef = referenceOf(c);
        await stageThree(() => ({ faq_ref: faqRef }))(c, async () => {
          await requireTransportIdempotency("API-ADM-CNT-006", () => ({
            params: { faq_ref: faqRef },
            query: {},
            body: updateBodyOf(c),
          }))(c, next);
        });
      },
      update: async (c) => {
        const context = contextOf(c, "API-ADM-CNT-006");
        const { expected_updated_at: expectedUpdatedAt, ...changes } = updateBodyOf(c);
        return answerOf(
          c,
          "API-ADM-CNT-006",
          await updateFaqItem(requireStore(), {
            ...context,
            faqRef: referenceOf(c),
            // Only the fields the body holds: an absent key stays absent in the parsed body.
            changes: changes as { question?: string; answer?: string; sort_order?: number },
            expectedUpdatedAt,
          }),
        ).data;
      },
    },
    publish: commandRoute("API-ADM-CNT-007", "publish"),
    archive: commandRoute("API-ADM-CNT-008", "archive"),
    restoreDraft: commandRoute("API-ADM-CNT-015", "restore-draft"),
  });
}
