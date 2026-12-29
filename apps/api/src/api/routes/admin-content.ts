// SPEC-110 §6 / §14: Administrator public content management (§46, §47). The resources are mounted from their own modules, so this
// file only composes them: the Event (API-ADM-CNT-001 / 002, ./admin-content-event.ts) and the Sponsor Logo reads and writes
// (API-ADM-CNT-017 to 020, ./admin-sponsor-logos.ts). A route added must also be registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC
// type is declared through @off-r39x/api-contract (DEV-API-002).
import { Hono } from "hono";
import type { ApiEnvironment } from "../failure.ts";
import { type AdminEventRouteDependencies, createAdminEventRoutes } from "./admin-content-event.ts";
import {
  type AdminSponsorLogosRouteDependencies,
  createAdminSponsorLogosRoutes,
} from "./admin-sponsor-logos.ts";

export type AdminContentRouteDependencies = AdminEventRouteDependencies &
  AdminSponsorLogosRouteDependencies;

export function createAdminContentRoutes(dependencies: AdminContentRouteDependencies) {
  return new Hono<ApiEnvironment>()
    .route("/", createAdminEventRoutes(dependencies))
    .route("/", createAdminSponsorLogosRoutes(dependencies));
}
