// SPEC-110 §6 / §14 / §46: Administrator FAQ management, so far the reads API-ADM-CNT-003 (the list) and API-ADM-CNT-004 (the
// detail). A route added here must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is
// declared through @off-r39x/api-contract (DEV-API-002).
import {
  adminFaqDetailSchema,
  adminFaqListItemSchema,
  adminFaqListResponseSchema,
  createAdminFaqsRpc,
  faqListQuerySchema,
  faqRefParamSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { AuditWriteFailureMetrics } from "@off-r39x/observability";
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
  type FaqItemStore,
  type FaqReadResult,
  listFaqItems,
  readFaqItem,
} from "../services/index.ts";

// API-ADM-CNT-003: the one sort key is the integer `sort_order`; the Public Reference breaks ties.
const faqListCursor = defineListCursor({
  operationId: "API-ADM-CNT-003",
  keys: z.tuple([z.number().int()]),
});
const faqListItemsSchema = z.array(adminFaqListItemSchema);

export interface AdminFaqsRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-ADM-CNT-003 / 004. Absent => the routes fail closed (503). */
    readonly faqItems?: FaqItemStore | undefined;
    /** SPEC-160 §36.3: the Audit of a Capability denial. Absent => the routes fail closed (503). */
    readonly capabilityDenials?: CapabilityDenialStore | undefined;
    /** API-ADM-CNT-003. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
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
 * Order (SPEC-110 §46.1 item 10, §24): the dependencies (503), token, Principal, Email, `public_content.manage`, then the
 * query and the cursor (400, never the first page) or the path, then the one read. Nothing is written but the Audit of a
 * Capability denial.
 */
export function createAdminFaqsRoutes(dependencies: AdminFaqsRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, faqItems, capabilityDenials, listCursorKey, auditWriteFailures } = dependencies.app;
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
  });
}
