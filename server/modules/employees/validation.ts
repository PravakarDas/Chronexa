// Input validation for employee management. Shapes only; authorization and
// business rules are in the services. Empty optional fields become null.
import { z } from "zod";
import { newPasswordSchema } from "@/lib/password-policy";

const uuid = z.string().uuid();

// Letters (any script), marks, digits, spaces and common name punctuation.
const PERSON_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .,'’-]*$/u;
// Free text for titles and departments: no control characters or markup.
const LABEL_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,&()'’/+_#:-]*$/u;
export const EMPLOYEE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
// International numbers: optional leading +, then digits and the usual
// separators. 7–15 digits (E.164 allows at most 15).
const PHONE_CHARS_RE = /^\+?[0-9][0-9 ().-]{4,38}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const personNameSchema = z
  .string()
  .trim()
  .min(2, "Name must be at least 2 characters.")
  .max(100, "Name must be at most 100 characters.")
  .regex(PERSON_NAME_RE, "Name contains characters that are not allowed.");

export const workEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "Email must be at most 254 characters.")
  .pipe(z.email("Enter a valid email address."));

/** "" / null / undefined → null; otherwise trimmed and checked. */
function optionalText(max: number, label: string, re: RegExp, message: string) {
  return z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (v == null ? null : v.trim()))
    .transform((v) => (v === "" ? null : v))
    .pipe(
      z
        .string()
        .max(max, `${label} must be at most ${max} characters.`)
        .regex(re, message)
        .nullable(),
    );
}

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

export const phoneSchema = optionalText(
  40,
  "Phone",
  PHONE_CHARS_RE,
  "Enter a phone number such as +880 1712 345678.",
).refine(
  (v) => {
    if (v === null) return true;
    const digits = v.replace(/\D/g, "").length;
    return digits >= 7 && digits <= 15;
  },
  { message: "A phone number has 7 to 15 digits." },
);

export const startDateSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()))
  .refine(
    (v) => {
      if (v === null) return true;
      if (!DATE_RE.test(v)) return false;
      const d = new Date(`${v}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) return false;
      // Rejects 2026-02-31 and similar (Date rolls them over).
      if (d.toISOString().slice(0, 10) !== v) return false;
      const year = d.getUTCFullYear();
      return year >= 1950 && year <= 2100;
    },
    { message: "Enter a valid date (YYYY-MM-DD)." },
  );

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
