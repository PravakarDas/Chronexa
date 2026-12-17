// Input validation for employee management. Shapes only; authorization and
// business rules are in the services. Empty optional fields become null.
import { z } from "zod";
import { newPasswordSchema } from "@/lib/password-policy";
import {
  LABEL_RE,
  emailAddressSchema,
  optionalDateSchema,
  optionalText,
  personNameSchema,
  phoneSchema,
} from "@/lib/validation/common";

const uuid = z.string().uuid();

export const EMPLOYEE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

// Shared schemas (lib/validation/common.ts), re-exported under their
// original names so existing imports keep working.
export { personNameSchema, phoneSchema };
export const workEmailSchema = emailAddressSchema;

export const jobTitleSchema = optionalText(
  100,
  "Job title",
  LABEL_RE,
  "Job title contains characters that are not allowed.",
);
export const departmentSchema = optionalText(
  100,
  "Department",
  LABEL_RE,
  "Department contains characters that are not allowed.",
);
export const employeeCodeSchema = optionalText(
  40,
  "Employee code",
  EMPLOYEE_CODE_RE,
  "Use letters, digits and . _ / - only, starting with a letter or digit.",
);

export const startDateSchema = optionalDateSchema;

const profileShape = {
  jobTitle: jobTitleSchema,
  department: departmentSchema,
  phone: phoneSchema,
  employeeCode: employeeCodeSchema,
  startDate: startDateSchema,
};

export const PROFILE_FIELDS = [
  "jobTitle",
  "department",
  "phone",
  "employeeCode",
  "startDate",
] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export const createEmployeeSchema = z.object({
  name: personNameSchema,
  email: workEmailSchema,
  roleId: uuid,
  ...profileShape,
});

export const updateEmployeeSchema = z.object({
  employeeUserId: uuid,
  expectedVersion: z.number().int().min(1),
  name: personNameSchema,
  /** Only accepted while the employee's invitation is pending. */
  email: workEmailSchema.optional(),
  ...profileShape,
});

export const employeeStatusChangeSchema = z.object({
  employeeUserId: uuid,
  expectedVersion: z.number().int().min(1),
});

/**
 * Deactivation. When the employee owns non-archived projects, an active
 * replacement project owner is required (C3); empty means none chosen.
 */
export const deactivateEmployeeSchema = employeeStatusChangeSchema.extend({
  replacementOwnerUserId: z
    .union([uuid, z.literal(""), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
});

export const employeeRefSchema = z.object({ employeeUserId: uuid });

export const EMPLOYEE_LIST_STATUSES = [
  "active",
  "inactive",
  "invited",
  "expired",
] as const;
export type EmployeeListStatus = (typeof EMPLOYEE_LIST_STATUSES)[number];

export const activityListSchema = z.object({
  employeeUserId: uuid,
  page: z.number().int().min(1).max(10_000).default(1),
});

// 32 random bytes, base64url without padding.
export const invitationTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "Invalid token.");

export const acceptInvitationSchema = z.object({
  token: invitationTokenSchema,
  password: newPasswordSchema,
});

export type CreateEmployeeInput = z.input<typeof createEmployeeSchema>;
export type UpdateEmployeeInput = z.input<typeof updateEmployeeSchema>;
