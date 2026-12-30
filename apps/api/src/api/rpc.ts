// SPEC-110 §15. Only the Browser RPC namespaces (public / self / staff / admin) are mounted here.
// Webhook (§6, DEV-API-002, DEV-API-008), health and the /auth/* proxy are not RPC, so app.ts
// mounts them separately. The AppType definition lives in @off-r39x/api-contract only.
import type { Hono } from "hono";
import type { ApiEnvironment } from "./failure.ts";
import {
  type AdminAnnouncementsRouteDependencies,
  createAdminAnnouncementsRoutes,
} from "./routes/admin-announcements.ts";
import {
  type AdminContentRouteDependencies,
  createAdminContentRoutes,
} from "./routes/admin-content.ts";
import { type AdminFaqsRouteDependencies, createAdminFaqsRoutes } from "./routes/admin-faqs.ts";
import { createAdminGoodsRoutes } from "./routes/admin-goods.ts";
import { createAdminHandoffsRoutes } from "./routes/admin-handoffs.ts";
import { createAdminKaraokeRoutes } from "./routes/admin-karaoke.ts";
import { createAdminOrdersRoutes } from "./routes/admin-orders.ts";
import { createAdminRecoveryRoutes } from "./routes/admin-recovery.ts";
import { type AdminRolesRouteDependencies, createAdminRolesRoutes } from "./routes/admin-roles.ts";
import { type AdminSalesRouteDependencies, createAdminSalesRoutes } from "./routes/admin-sales.ts";
import type { AdminSponsorLogosRouteDependencies } from "./routes/admin-sponsor-logos.ts";
import { createAdminTicketsRoutes } from "./routes/admin-tickets.ts";
import { createPublicRoutes, type PublicRouteDependencies } from "./routes/public.ts";
import { createSelfGoodsRoutes } from "./routes/self-goods.ts";
import { createSelfKaraokeRoutes } from "./routes/self-karaoke.ts";
import {
  createOrderCancelRoutes,
  type OrderCancelRouteDependencies,
} from "./routes/self-order-cancel.ts";
import {
  type CheckoutRouteDependencies,
  createCheckoutRoutes,
} from "./routes/self-order-checkout.ts";
import {
  createCartPurchaseRoutes,
  createEntryPurchaseRoutes,
  createOwnerOrderRoutes,
  createSelfOrdersRoutes,
  type OwnerOrderRouteDependencies,
  type SelfOrdersRouteDependencies,
} from "./routes/self-orders.ts";
import {
  createSelfProfileRoutes,
  type SelfProfileRouteDependencies,
} from "./routes/self-profile.ts";
import {
  createSelfTicketsRoutes,
  type OwnerTicketRouteDependencies,
} from "./routes/self-tickets.ts";
import { createStaffCheckinRoutes } from "./routes/staff-checkin.ts";
import { createStaffGoodsRoutes } from "./routes/staff-goods.ts";

export type { AppType } from "@off-r39x/api-contract";

export function mountRpcRoutes(
  app: Hono<ApiEnvironment>,
  dependencies: SelfProfileRouteDependencies &
    PublicRouteDependencies &
    SelfOrdersRouteDependencies &
    OwnerOrderRouteDependencies &
    OwnerTicketRouteDependencies &
    OrderCancelRouteDependencies &
    CheckoutRouteDependencies &
    AdminRolesRouteDependencies &
    AdminSalesRouteDependencies &
    AdminSponsorLogosRouteDependencies &
    AdminFaqsRouteDependencies &
    AdminContentRouteDependencies &
    AdminAnnouncementsRouteDependencies,
): void {
  app.route("/", createPublicRoutes(dependencies));
  app.route("/", createSelfProfileRoutes(dependencies));
  app.route("/", createSelfOrdersRoutes(dependencies));
  app.route("/", createOwnerOrderRoutes(dependencies));
  // API-PUR-ENTRY-001, API-PUR-CART-001 and API-CHK-001 exist only with a purchase start dependency (the registry has them under
  // the same condition).
  if (dependencies.app.purchaseStart) {
    app.route("/", createEntryPurchaseRoutes(dependencies));
    app.route("/", createCartPurchaseRoutes(dependencies));
    // API-CHK-001 continues the Order of a purchase start, so it is mounted with it (plan Q4 = A), as the registry has it.
    app.route("/", createCheckoutRoutes(dependencies));
  }
  // API-ORD-002 exists only with an order cancellation dependency (the registry has it under the same condition).
  if (dependencies.app.orderCancellation) app.route("/", createOrderCancelRoutes(dependencies));
  app.route("/", createSelfTicketsRoutes(dependencies));
  app.route("/", createSelfKaraokeRoutes());
  app.route("/", createSelfGoodsRoutes());
  app.route("/", createStaffCheckinRoutes());
  app.route("/", createStaffGoodsRoutes());
  app.route("/", createAdminOrdersRoutes());
  app.route("/", createAdminTicketsRoutes());
  app.route("/", createAdminKaraokeRoutes());
  app.route("/", createAdminSalesRoutes(dependencies));
  app.route("/", createAdminGoodsRoutes());
  app.route("/", createAdminHandoffsRoutes());
  app.route("/", createAdminContentRoutes(dependencies));
  app.route("/", createAdminFaqsRoutes(dependencies));
  app.route("/", createAdminRolesRoutes(dependencies));
  app.route("/", createAdminAnnouncementsRoutes(dependencies));
  app.route("/", createAdminRecoveryRoutes());
}
