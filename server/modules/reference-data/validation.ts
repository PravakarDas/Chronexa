// Input validation for reference data. Shapes only; authorization and rules
// are in the services.
import { z } from "zod";
import { REFERENCE_CATEGORY_KEYS } from "./categories";

const uuid = z.string().uuid();
const version = z.number().int().min(1);

const LABEL_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,&()'’/+_#:@-]*$/u;
const PLAIN_TEXT_RE = /^[^\p{Cc}<>]*$/u;

export const categorySchema = z.enum(
  REFERENCE_CATEGORY_KEYS as [string, ...string[]],
  { message: "Unknown reference-data category." },
);

export const referenceLabelSchema = z
  .string()
  .trim()
  .min(1, "Enter a name.")
  .max(100, "Name must be at most 100 characters.")
  .regex(LABEL_RE, "Name contains characters that are not allowed.");

const descriptionSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()))
  .pipe(
    z
      .string()
      .max(500, "Description must be at most 500 characters.")
      .regex(
        PLAIN_TEXT_RE,
        "Description contains characters that are not allowed.",
      )
      .nullable(),
  );

const sortOrderSchema = z
  .number()
  .int("Sort order must be a whole number.")
  .min(-100_000)
  .max(100_000)
  .optional()
  .default(0);

export const createReferenceItemSchema = z.object({
  category: categorySchema,
  label: referenceLabelSchema,
  description: descriptionSchema,
  sortOrder: sortOrderSchema,
});

export const updateReferenceItemSchema = z.object({
  id: uuid,
  expectedVersion: version,
  label: referenceLabelSchema,
  description: descriptionSchema,
  sortOrder: sortOrderSchema,
});

export const referenceItemRefSchema = z.object({
  id: uuid,
  expectedVersion: version,
});

export const setReferenceItemActiveSchema = referenceItemRefSchema.extend({
  active: z.boolean(),
});

export const listReferenceItemsSchema = z.object({
  category: categorySchema,
  includeArchived: z.boolean().optional().default(false),
});

export const countryCodeSchema = z
  .string()
  .regex(/^[A-Z]{2}$/, "Unknown country.");

export const setCountryActiveSchema = z.object({
  code: countryCodeSchema,
  expectedVersion: version,
  active: z.boolean(),
});

export const COUNTRY_LIST_STATUSES = ["all", "active", "inactive"] as const;

export const listCountriesSchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(COUNTRY_LIST_STATUSES).optional().default("all"),
  page: z.number().int().min(1).max(1000).optional().default(1),
});
