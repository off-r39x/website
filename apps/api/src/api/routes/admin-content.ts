// SPEC-110 §6 / §14: Administrator public content management (§46, §47). The resources are mounted from their own modules, so this
// file only composes them: the Sponsor Logo reads (API-ADM-CNT-017 / 018, ./admin-sponsor-logos.ts). A route added must also be
// registered in ../routes.ts ROUTES (DEV-RLM-005), and its Browser RPC type is declared through @off-r39x/api-contract (DEV-API-002).
import { Hono } from "hono";
import type { ApiEnvironment } from "../failure.ts";
import {
  type AdminSponsorLogosRouteDependencies,
  createAdminSponsorLogosRoutes,
} from "./admin-sponsor-logos.ts";

export function createAdminContentRoutes(dependencies: AdminSponsorLogosRouteDependencies) {
  return new Hono<ApiEnvironment>().route("/", createAdminSponsorLogosRoutes(dependencies));
}
