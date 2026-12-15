// Input validation for access-management operations. Shapes only; the
// registry checks (registered keys, scopes, prerequisites) are in grants.ts.
import { z } from "zod";
import { SCOPES } from "@/server/core/registry/types";

// Letters, digits, spaces and common punctuation; no control characters.
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,&()'/_-]*$/u;

export const roleIdSchema = z.string().uuid();

export const roleNameSchema = z
  .string()
  .trim()
  .min(2, "Name must be at least 2 characters.")
  .max(100, "Name must be at most 100 characters.")
  .regex(NAME_RE, "Name contains characters that are not allowed.");

export const roleDescriptionSchema = z
  .string()
  .trim()
  .max(500, "Description must be at most 500 characters.")
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();

export const grantInputSchema = z.object({
  key: z.string().min(3).max(150),
  scope: z.enum(SCOPES).nullable(),
});

export const grantListSchema = z
  .array(grantInputSchema)
  .max(500)
  .superRefine((grants, ctx) => {
    const seen = new Set<string>();
    for (const g of grants) {
      if (seen.has(g.key)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate permission ${g.key}.`,
        });
      }
      seen.add(g.key);
    }
  });

export const createRoleSchema = z.object({
  name: roleNameSchema,
  description: roleDescriptionSchema,
  grants: grantListSchema.default([]),
});

export const updateRoleSchema = z.object({
  roleId: roleIdSchema,
  expectedVersion: z.number().int().min(1),
  name: roleNameSchema,
  description: roleDescriptionSchema,
  grants: grantListSchema,
});

export const setRoleActiveSchema = z.object({
  roleId: roleIdSchema,
  active: z.boolean(),
  expectedVersion: z.number().int().min(1),
});

export const archiveRoleSchema = z.object({
  roleId: roleIdSchema,
  expectedVersion: z.number().int().min(1),
});

export const duplicateRoleSchema = z.object({
  sourceRoleId: roleIdSchema,
  name: roleNameSchema,
  description: roleDescriptionSchema,
});

export const assignRoleSchema = z.object({
  employeeUserId: z.string().uuid(),
  roleId: roleIdSchema,
  /** The role the editor saw; rejects the change if someone else moved them. */
  expectedCurrentRoleId: roleIdSchema,
});

export const setModuleEnabledSchema = z.object({
  moduleKey: z.string().min(1).max(64),
  enabled: z.boolean(),
});

export const listRolesSchema = z.object({
  status: z.enum(["active", "inactive", "archived", "all"]).default("all"),
  search: z.string().trim().max(100).optional(),
});

export const listEmployeesSchema = z.object({
  search: z.string().trim().max(100).optional(),
  roleId: roleIdSchema.optional(),
  status: z.enum(["active", "inactive", "invited", "expired"]).optional(),
  page: z.number().int().min(1).max(10_000).default(1),
});

export type CreateRoleInput = z.input<typeof createRoleSchema>;
export type UpdateRoleInput = z.input<typeof updateRoleSchema>;
export type GrantInput = z.infer<typeof grantInputSchema>;
