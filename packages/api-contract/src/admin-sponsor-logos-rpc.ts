import { type Context, type Env, Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { envelope } from "./envelope.ts";
import {
  type AdminSponsorLogoDetail,
  type AdminSponsorLogoListResponse,
  adminSponsorLogoDetailSchema,
  adminSponsorLogoListResponseSchema,
  type sponsorLogoCreateRequestSchema,
  type sponsorLogoListQuerySchema,
  type sponsorLogoPublicationRequestSchema,
  type sponsorLogoUpdateRequestSchema,
} from "./schemas/sponsor-logo.ts";

// Only `in` is declared, as for the other list queries: validateQuery stores the parsed query outside Hono's validated data.
type SponsorLogoListQueryInput = {
  in: { query?: z.input<typeof sponsorLogoListQuerySchema> };
};
// API-ADM-CNT-019 to 021: only `in` is declared, as for the other bodies (validateJson stores the parsed body outside Hono's data).
type SponsorLogoCreateInput = { in: { json: z.input<typeof sponsorLogoCreateRequestSchema> } };
type SponsorLogoUpdateInput = { in: { json: z.input<typeof sponsorLogoUpdateRequestSchema> } };
type SponsorLogoPublicationInput = {
  in: { json: z.input<typeof sponsorLogoPublicationRequestSchema> };
};
const SPONSOR_LOGOS = "/api/v1/admin/sponsor-logos";
const SPONSOR_LOGO = "/api/v1/admin/sponsor-logos/:logo_ref";
const SPONSOR_LOGO_PUBLICATION = "/api/v1/admin/sponsor-logos/:logo_ref/publication";

/**
 * SPEC-110 §47.1: the Administrator's Sponsor Logo Operations: API-ADM-CNT-017 (the list), 018 (the detail), 019 (the create)
 * 020 (the edit) and 021 (the publication command). The server mounts this same builder (DEV-API-002). Each Operation takes
 * `guard`, the request check
 * (`query` / `body` / `param`), for a mutation `admission` (Stage 3, then the Idempotency-Key) and then the handler.
 */
export function createAdminSponsorLogosRpc<E extends Env>(dependencies: {
  requestId: (c: Context<E>) => string;
  /** API-ADM-CNT-017. `query` validates `state`, `limit` and `cursor` after the guard. */
  list: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E, string, SponsorLogoListQueryInput>;
    load: (
      c: Context<E, typeof SPONSOR_LOGOS, SponsorLogoListQueryInput>,
    ) => Promise<AdminSponsorLogoListResponse>;
  };
  /** API-ADM-CNT-018. `param` validates the path reference after the guard. */
  detail: {
    guard: MiddlewareHandler<E>;
    param: MiddlewareHandler<E>;
    load: (c: Context<E, typeof SPONSOR_LOGO>) => Promise<AdminSponsorLogoDetail>;
  };
  /** API-ADM-CNT-019. `create` reports whether the Logo was created (201) or this is a replay (200). */
  create: {
    guard: MiddlewareHandler<E>;
    query: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof SPONSOR_LOGOS, SponsorLogoCreateInput>;
    admission: MiddlewareHandler<E>;
    create: (
      c: Context<E, typeof SPONSOR_LOGOS, SponsorLogoCreateInput>,
    ) => Promise<{ created: boolean; data: AdminSponsorLogoDetail }>;
  };
  /** API-ADM-CNT-020. `param` refuses a query and validates the path reference, after the body. */
  update: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof SPONSOR_LOGO, SponsorLogoUpdateInput>;
    param: MiddlewareHandler<E>;
    admission: MiddlewareHandler<E>;
    update: (
      c: Context<E, typeof SPONSOR_LOGO, SponsorLogoUpdateInput>,
    ) => Promise<AdminSponsorLogoDetail>;
  };
  /** API-ADM-CNT-021. The order of `update`. */
  publication: {
    guard: MiddlewareHandler<E>;
    body: MiddlewareHandler<E, typeof SPONSOR_LOGO_PUBLICATION, SponsorLogoPublicationInput>;
    param: MiddlewareHandler<E>;
    admission: MiddlewareHandler<E>;
    change: (
      c: Context<E, typeof SPONSOR_LOGO_PUBLICATION, SponsorLogoPublicationInput>,
    ) => Promise<AdminSponsorLogoDetail>;
  };
}) {
  return new Hono<E>()
    .get(
      SPONSOR_LOGOS,
      dependencies.list.guard,
      dependencies.list.query,
      async (c: Context<E, typeof SPONSOR_LOGOS, SponsorLogoListQueryInput>) =>
        c.json(
          envelope(
            adminSponsorLogoListResponseSchema,
            await dependencies.list.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .get(
      SPONSOR_LOGO,
      dependencies.detail.guard,
      dependencies.detail.param,
      async (c: Context<E, typeof SPONSOR_LOGO>) =>
        c.json(
          envelope(
            adminSponsorLogoDetailSchema,
            await dependencies.detail.load(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      SPONSOR_LOGOS,
      dependencies.create.guard,
      dependencies.create.query,
      dependencies.create.body,
      dependencies.create.admission,
      async (c: Context<E, typeof SPONSOR_LOGOS, SponsorLogoCreateInput>) => {
        const result = await dependencies.create.create(c);
        return c.json(
          envelope(adminSponsorLogoDetailSchema, result.data, dependencies.requestId(c)),
          result.created ? 201 : 200,
        );
      },
    )
    .patch(
      SPONSOR_LOGO,
      dependencies.update.guard,
      dependencies.update.body,
      dependencies.update.param,
      dependencies.update.admission,
      async (c: Context<E, typeof SPONSOR_LOGO, SponsorLogoUpdateInput>) =>
        c.json(
          envelope(
            adminSponsorLogoDetailSchema,
            await dependencies.update.update(c),
            dependencies.requestId(c),
          ),
        ),
    )
    .post(
      SPONSOR_LOGO_PUBLICATION,
      dependencies.publication.guard,
      dependencies.publication.body,
      dependencies.publication.param,
      dependencies.publication.admission,
      async (c: Context<E, typeof SPONSOR_LOGO_PUBLICATION, SponsorLogoPublicationInput>) =>
        c.json(
          envelope(
            adminSponsorLogoDetailSchema,
            await dependencies.publication.change(c),
            dependencies.requestId(c),
          ),
        ),
    );
}
