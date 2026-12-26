import { z } from "zod";
import { isoUtcTimestampSchema, lowerCaseUuidSchema } from "./common.ts";
import { listDataSchema, listQuerySchema } from "./list.ts";
import { publicRefParamSchema } from "./public.ts";

/**
 * SPEC-110 §48.3.7 `roleAssignmentListQuery` (API-ADM-ROL-001, API-ADM-READ-003): the allowlist exactly. `target_profile_ref` is
 * a Public Reference of any case (`publicRefInput`, lower-cased); the period is an ISO 8601 UTC instant (`z.string().datetime()`,
 * no offset). Sort is fixed (`granted_at DESC, public_ref DESC`); no sort parameter exists.
 */
export const roleAssignmentListQuerySchema = listQuerySchema({
  role: z.enum(["STAFF", "ADMINISTRATOR"]).optional(),
  state: z.enum(["ACTIVE", "REVOKED"]).optional(),
  target_profile_ref: publicRefParamSchema.optional(),
  granted_from: z.string().datetime().optional(),
  granted_to: z.string().datetime().optional(),
});

/**
 * SPEC-110 §48 Role Assignment summary (UCR-110-024): eight keys, always present. The safe actor summary is the granter's and
 * the revoker's Business Profile Public Reference only; no Email, display name, Auth Subject or Internal ID. An ACTIVE row has
 * neither `revoked_at` nor `revoked_by_profile_ref`; a REVOKED row has `revoked_at`.
 */
export const roleAssignmentSummarySchema = z
  .strictObject({
    role_assignment_ref: lowerCaseUuidSchema,
    target_profile_ref: lowerCaseUuidSchema,
    role: z.enum(["STAFF", "ADMINISTRATOR"]),
    state: z.enum(["ACTIVE", "REVOKED"]),
    granted_at: isoUtcTimestampSchema,
    revoked_at: isoUtcTimestampSchema.nullable(),
    granted_by_profile_ref: lowerCaseUuidSchema.nullable(),
    revoked_by_profile_ref: lowerCaseUuidSchema.nullable(),
  })
  .refine((item) =>
    item.state === "ACTIVE"
      ? item.revoked_at === null && item.revoked_by_profile_ref === null
      : item.revoked_at !== null,
  );
export type RoleAssignmentSummary = z.infer<typeof roleAssignmentSummarySchema>;

/** SPEC-110 §12 list envelope of API-ADM-ROL-001. */
export const roleAssignmentListResponseSchema = listDataSchema(roleAssignmentSummarySchema);
export type RoleAssignmentList = z.infer<typeof roleAssignmentListResponseSchema>;

/**
 * SPEC-110 §48 API-ADM-ROL-002 body: exactly `{ target_profile_ref, role }` (strict). `target_profile_ref` is a Public Reference
 * of any case (`publicRefInput`, lower-cased). No Client permission union, capability checkbox, state or granter is accepted.
 */
export const roleAssignmentGrantRequestSchema = z.strictObject({
  target_profile_ref: publicRefParamSchema,
  role: z.enum(["STAFF", "ADMINISTRATOR"]),
});
export type RoleAssignmentGrantRequest = z.infer<typeof roleAssignmentGrantRequestSchema>;

/**
 * SPEC-110 §48 API-ADM-ROL-003 body (UCR-110-026): exactly `{}` (strict). No target state, Role, Capability or revoker is accepted.
 */
export const roleAssignmentDeactivateRequestSchema = z.strictObject({});
export type RoleAssignmentDeactivateRequest = z.infer<typeof roleAssignmentDeactivateRequestSchema>;

/** SPEC-110 §48 API-ADM-ROL-003 path parameter `role_assignment_ref` (`publicRefInput`, lower-cased). */
export const roleAssignmentRefParamSchema = publicRefParamSchema;
