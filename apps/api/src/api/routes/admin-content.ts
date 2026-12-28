// SPEC-110 §6 / §14: Administrator public content management (§46). The mount point of the resources' route modules. A route added
// there must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is declared through
// @off-r39x/api-contract (DEV-API-002).
import { Hono } from "hono";
import type { ApiEnvironment } from "../failure.ts";
import { type AdminEventRouteDependencies, createAdminEventRoutes } from "./admin-content-event.ts";

export type AdminContentRouteDependencies = AdminEventRouteDependencies;

export function createAdminContentRoutes(dependencies: AdminContentRouteDependencies) {
  return new Hono<ApiEnvironment>().route("/", createAdminEventRoutes(dependencies));
}
