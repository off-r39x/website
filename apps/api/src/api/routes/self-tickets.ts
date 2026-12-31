// SPEC-110 §6 / §14 / §33: the signed-in owner's Entry Ticket endpoints, API-TKT-001 (the list), API-TKT-002 (the
// detail) and API-TKT-003 (the Entry QR). A route added here must also be registered in ../routes.ts ROUTES
// (DEV-RLM-005), and its Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
//
// Order: token, Email, Business Profile (403 when there is none; nothing is read), `tickets.self.read`, then the input.
// The list additionally needs the cursor key first (503 when absent, before the Principal store); its query and cursor
// are refused (400, never the first page) before the database, and the cursor is bound to the Operation and to the
// Principal's Profile (API-QRY-005). The detail reads no query. The two reads write nothing, and the owner is the
// verified Principal's Profile only (DEV-API-005).
//
// The QR (UCR-110-035) reads no query either. After the same guard: the path (400), the owner-safe lookup (404; Stage 3
// is not consumed, SEC-ABU-029), Stage 3 on `ticket_ref`, then the service, which may issue the first Token. A GET that
// writes is by design (TQR-TOK-010): every repeat, HEAD included, converges on the same Token. The payload is in the
// 200 body only, never in a log or an error (REL-TQR-011).
import {
  createSelfEntryTicketsRpc,
  entryTicketDetailResponseSchema,
  entryTicketListQuerySchema,
  entryTicketListResponseSchema,
  entryTicketQrResponseSchema,
  ticketRefParamSchema,
} from "@off-r39x/api-contract";
import type { PrincipalStore, TokenVerifier } from "@off-r39x/auth";
import type { LogEvent } from "@off-r39x/observability";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { actorContext } from "../actor-context.ts";
import { logFailClosed } from "../fail-closed.ts";
import { type ApiEnvironment, ApiFailure } from "../failure.ts";
import { requireCapability } from "../middleware/capability.ts";
import { requirePrincipal, requireVerifiedEmail } from "../middleware/principal.ts";
import { validateQuery } from "../middleware/query.ts";
import { operationContext } from "../middleware/request-context.ts";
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
import { emitReviewLifecycle } from "../review-lifecycle.ts";
import {
  listOwnEntryTickets,
  type OwnerEntryTicketReadStore,
  type OwnerTicketQrDeps,
  readOwnEntryQr,
  readOwnEntryTicket,
} from "../services/index.ts";

export interface OwnerTicketRouteDependencies {
  readonly app: {
    readonly auth?: { verifier: TokenVerifier; store: PrincipalStore } | undefined;
    /** API-TKT-001 / 002. Absent => both routes fail closed (503). */
    readonly ownerTickets?: OwnerEntryTicketReadStore | undefined;
    /** API-TKT-001. Absent => the list fails closed (503), the first page included. */
    readonly listCursorKey?: CursorKey | undefined;
    readonly rateLimit?: AppRateLimit | undefined;
    /** API-TKT-003. Absent => the QR route fails closed (503). */
    readonly ownerTicketQr?: OwnerTicketQrDeps | undefined;
  };
  readonly principalHooks: PrincipalRateLimitHooks | undefined;
}

// The one sort key of the list cursor: the microsecond UTC instant of `issued_at`.
const ticketListCursor = defineListCursor({
  operationId: "API-TKT-001",
  keys: z.tuple([z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)]),
});

// The cursor schema has already checked the key; this narrows its type.
function sortKeyOf(keys: readonly unknown[]): string {
  const [key] = keys;
  if (typeof key !== "string") throw new ApiFailure("VALIDATION_FAILED");
  return key;
}

/** An event about the Ticket of the request (SPEC-160 §26). A logging failure never changes the answer. */
function logTicketEvent(
  c: Context<ApiEnvironment>,
  ticketRef: string,
  event: Pick<LogEvent, "event_name" | "level" | "result" | "failure_class" | "error_code">,
): void {
  try {
    c.get("logger")?.log({
      ...event,
      is_retry: false,
      target_type: "ENTRY_TICKET",
      target_ref: ticketRef,
      request_id: c.get("requestId"),
      ...operationContext(c),
      ...actorContext(c),
    });
  } catch {
    /* Logging is not business authority; the response is already decided. */
  }
}

export function createSelfTicketsRoutes(dependencies: OwnerTicketRouteDependencies) {
  const { principalHooks } = dependencies;
  const { auth, ownerTickets, listCursorKey, ownerTicketQr, rateLimit } = dependencies.app;
  const requireTickets = () => {
    if (!ownerTickets) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
  };
  // Fail closed when a dependency is missing, before the Principal store is touched.
  const guardWith =
    (precondition: () => void): MiddlewareHandler<ApiEnvironment> =>
    async (c, next) => {
      if (!auth || !principalHooks) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      precondition();
      await requirePrincipal(
        auth.verifier,
        auth.store,
        principalHooks,
      )(c, async () => {
        await requireVerifiedEmail()(c, async () => {
          await requireCapability("tickets.self.read")(c, next);
        });
      });
    };
  const listQuery = validateQuery(entryTicketListQuerySchema);
  const ticketRefOf = (c: Context<ApiEnvironment>): string => {
    const parsed = ticketRefParamSchema.safeParse(c.req.param("ticket_ref"));
    if (!parsed.success) throw new ApiFailure("VALIDATION_FAILED");
    return parsed.data;
  };
  const qrAdmission: MiddlewareHandler<ApiEnvironment> = async (c, next) => {
    // The guard already answered 503 without them, so this is unreachable in a wired app.
    if (!ownerTicketQr || !rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
    const found = await ownerTicketQr.store.findOwnerTicket({
      profileRef: c.get("principal").profileRef,
      ticketRef: ticketRefOf(c),
    });
    if (found.kind === "unavailable") throw new ApiFailure("DATABASE_TEMPORARY_FAILURE");
    // A missing Ticket, another Profile's and one of an unconfirmed Order are the same answer (AR-OWN-007).
    if (found.kind === "not_found") throw new ApiFailure("RESOURCE_NOT_FOUND");
    await requireResourceRateLimit(rateLimit.limiter, (context) => ({
      ticket_ref: ticketRefOf(context),
    }))(c, next);
  };
  return createSelfEntryTicketsRpc<ApiEnvironment>({
    requestId: (c) => c.get("requestId"),
    list: {
      guard: guardWith(() => {
        requireTickets();
        requireListCursorKey(listCursorKey);
      }),
      query: listQuery,
      load: async (c) => {
        if (!ownerTickets) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const query = listQuery.read(c);
        const key = requireListCursorKey(listCursorKey);
        const scope = { profile_ref: c.get("principal").profileRef };
        const position = readListCursor(ticketListCursor, key, query, scope);
        const result = await listOwnEntryTickets(ownerTickets, {
          profileRef: scope.profile_ref,
          after: position && { issuedAt: sortKeyOf(position.keys), ticketRef: position.publicRef },
          limit: query.limit,
        });
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const { items, next } = result.data;
        // An unencodable position (a sort key of the wrong form) throws: a producer defect, 500.
        const nextCursor = next
          ? ticketListCursor.encode(
              key,
              { keys: [next.issuedAt], publicRef: next.ticketRef },
              listCursorBinding(query, scope),
            )
          : null;
        // A response the schema refuses is a producer defect (DEV-API-003): fail closed, never send it.
        const parsed = entryTicketListResponseSchema.safeParse({
          items,
          page: { next_cursor: nextCursor, has_more: nextCursor !== null },
        });
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    detail: {
      guard: guardWith(requireTickets),
      load: async (c) => {
        if (!ownerTickets) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const result = await readOwnEntryTicket(ownerTickets, {
          profileRef: c.get("principal").profileRef,
          ticketRef: ticketRefOf(c),
        });
        if (result.kind === "rejected") throw new ApiFailure(result.code);
        if (result.kind === "temporary") throw new ApiFailure(result.code);
        if (result.kind !== "success") throw new ApiFailure("INTERNAL_ERROR");
        const parsed = entryTicketDetailResponseSchema.safeParse(result.data);
        if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
        return parsed.data;
      },
    },
    qr: {
      guard: guardWith(() => {
        if (!ownerTicketQr || !rateLimit) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
      }),
      admission: qrAdmission,
      load: async (c) => {
        if (!ownerTicketQr) throw new ApiFailure("TEMPORARY_UNAVAILABLE");
        const { profileRef } = c.get("principal");
        const ticketRef = ticketRefOf(c);
        const { answer, provisioned } = await readOwnEntryQr(ownerTicketQr, {
          profileRef,
          ticketRef,
        });
        // The Token is committed whatever is answered next.
        if (provisioned)
          logTicketEvent(c, ticketRef, {
            event_name: "qr.provisioning.completed",
            level: "INFO",
            result: "SUCCESS",
            failure_class: "SUCCESS",
          });
        // SPEC-150 §30 / OBS-TQR-005: the QR key control stopped the display.
        const qrKeyRefused = (
          errorCode: string,
          failureClass: "CONSISTENCY_FAILURE" | "SECURITY_FAILURE",
        ) =>
          logFailClosed(c, "qr_key", { level: "ERROR", result: "FAILED", errorCode, failureClass });
        switch (answer.kind) {
          case "success": {
            const parsed = entryTicketQrResponseSchema.safeParse(answer.data);
            if (!parsed.success) throw new ApiFailure("INTERNAL_ERROR");
            return parsed.data;
          }
          case "rejected":
            throw new ApiFailure(answer.code);
          case "checkin_inconsistent":
            // No Case here (REL-TQR-010): the Check-in route and the reconciliation record it.
            logTicketEvent(c, ticketRef, {
              event_name: "ticket.consistency_check.completed",
              level: "ERROR",
              result: "FAILED",
              failure_class: "CONSISTENCY_FAILURE",
              error_code: "CONSISTENCY_REVIEW_REQUIRED",
            });
            throw new ApiFailure("CONSISTENCY_REVIEW_REQUIRED");
          case "review_required":
            // The Case is committed (OBS-REC-007). The actor is the resolved one (OBS-REC-008, SPEC-160 §19.1).
            emitReviewLifecycle(c, answer.review, {
              actorRef: profileRef,
              actorType: actorContext(c).actor_type,
            });
            qrKeyRefused("CONSISTENCY_REVIEW_REQUIRED", "CONSISTENCY_FAILURE");
            throw new ApiFailure("CONSISTENCY_REVIEW_REQUIRED");
          case "temporary":
            if (answer.qrKeyRefusal) qrKeyRefused(answer.code, answer.qrKeyRefusal);
            throw new ApiFailure(answer.code);
          case "case_failed":
            qrKeyRefused("INTERNAL_ERROR", "CONSISTENCY_FAILURE");
            throw answer.error;
        }
      },
    },
  });
}
