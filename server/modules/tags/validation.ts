// Input validation for Tags. Shapes only: authorization, scope, transitions
// and commission rules live in the services and the database.
import { z } from "zod";
import { isIsoDate } from "@/lib/company-time";
import { emailAddressSchema } from "@/lib/validation/common";
import { DEVELOPERS_MAX, NOTES_MAX, REASON_MAX } from "./constants";
import { tagStatus } from "./schema";

const uuid = z.string().uuid();
const version = z.number().int().min(1);
const page = z.coerce.number().int().min(1).max(10_000).default(1);

const isoDate = z
  .string()
  .trim()
  .refine(isIsoDate, { message: "Enter a valid date (YYYY-MM-DD)." });

/** "" / null / missing → null. */
const optional = <T extends z.ZodTypeAny>(s: T) =>
  z
    .union([s, z.literal(""), z.null()])
    .optional()
    .transform(
      (v) => (v === "" || v === undefined ? null : v) as z.output<T> | null,
    );

const notes = z
  .union([z.string(), z.null()])
  .transform((v) => v?.trim() || null)
  .pipe(
    z
      .string()
      .max(NOTES_MAX, `Notes can be at most ${NOTES_MAX} characters.`)
      .nullable(),
  );

const reason = z
  .string()
  .trim()
  .min(1, "A reason is required.")
  .max(REASON_MAX, `A reason can be at most ${REASON_MAX} characters.`);

const optionalReason = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => v?.trim() || null)
  .pipe(
    z
      .string()
      .max(REASON_MAX, `A reason can be at most ${REASON_MAX} characters.`)
      .nullable(),
  );

// Sorted and unique: the same selection always has the same request hash.
const developers = z
  .array(uuid)
  .max(DEVELOPERS_MAX, `Choose at most ${DEVELOPERS_MAX} developers.`)
  .transform((ids) => [...new Set(ids.map((i) => i.toLowerCase()))].sort());

const confirmationToken = z.string().max(200).nullable().optional();

export const tagIdSchema = z.object({ tagId: uuid });

export const createTagSchema = z.object({
  requestId: uuid,
  projectId: uuid,
  taskId: optional(uuid),
  customerEmail: emailAddressSchema,
  zohoApplicationId: uuid,
  requestedOn: isoDate,
  notes: notes.default(null),
  developerUserIds: developers.default([]),
  confirmationToken,
});

/** A missing property is left as it is. */
export const updateTagSchema = z.object({
  tagId: uuid,
  expectedVersion: version,
  taskId: uuid.nullable().optional(),
  customerEmail: emailAddressSchema.optional(),
  zohoApplicationId: uuid.optional(),
  requestedOn: isoDate.optional(),
  notes: notes.optional(),
  developerUserIds: developers.optional(),
  confirmationToken,
});

export const changeStatusSchema = z.object({
  tagId: uuid,
  expectedVersion: version,
  status: z.enum(tagStatus.enumValues),
  /** The company date it took effect; not used when moving to pending. */
  effectiveOn: optional(isoDate),
  reason: optionalReason,
});

export const correctCommissionSchema = z.object({
  tagId: uuid,
  expectedVersion: version,
  developerUserIds: developers.refine((ids) => ids.length > 0, {
    message: "Choose at least one developer.",
  }),
  /** Use the rate now recorded for the tagged date instead of keeping it. */
  recalculateRate: z.boolean().default(false),
  reason,
});

const period = { from: optional(isoDate), to: optional(isoDate) };
const inOrder = (f: { from: string | null; to: string | null }) =>
  f.from === null || f.to === null || f.from <= f.to;
const order = {
  path: ["to"],
  message: "The end date cannot be before the start date.",
};

const recordFilters = {
  ...period,
  projectId: optional(uuid),
  clientId: optional(uuid),
  zohoApplicationId: optional(uuid),
  developerUserId: optional(uuid),
};

export const listTagsSchema = z
  .object({
    ...recordFilters,
    taskId: optional(uuid),
    status: optional(z.enum(tagStatus.enumValues)),
    /** Part of the customer email. */
    customer: optional(z.string().trim().toLowerCase().max(254)),
    /** By request date. */
    sort: z.enum(["newest", "oldest"]).default("newest"),
    page,
  })
  .refine(inOrder, order);

export const TAG_REPORT_GROUPS = [
  "status",
  "application",
  "client",
  "project",
  "developer",
  "month",
] as const;
export const COMMISSION_REPORT_GROUPS = [
  "application",
  "client",
  "project",
  "developer",
  "month",
] as const;

export const tagReportSchema = z
  .object({
    ...recordFilters,
    groupBy: z.enum(TAG_REPORT_GROUPS),
    status: optional(z.enum(tagStatus.enumValues)),
    page,
  })
  .refine(inOrder, order);

export const commissionReportSchema = z
  .object({
    ...recordFilters,
    groupBy: z.enum(COMMISSION_REPORT_GROUPS),
    page,
  })
  .refine(inOrder, order);

export const ownCommissionsSchema = z
  .object({ ...period, page })
  .refine(inOrder, order);

export const tagActivitySchema = z.object({ tagId: uuid, page });

const amount = z.string().trim().min(1, "Enter an amount.").max(30);

export const addRateSchema = z.object({
  /** null: the global default. */
  zohoApplicationId: uuid.nullable(),
  /** null: retire the rate from this date. "0" is an explicit zero. */
  amount: amount.nullable(),
  effectiveFrom: isoDate,
});

export const correctRateSchema = z.object({
  ruleId: uuid,
  expectedVersion: version,
  reason,
  /** null: the rate should not exist at all. */
  replacement: z
    .object({ amount: amount.nullable(), effectiveFrom: isoDate })
    .nullable(),
});

export const rateOnSchema = z.object({
  zohoApplicationId: uuid,
  date: isoDate,
});

export const listRatesSchema = z.object({
  includeVoided: z.boolean().default(false),
  page,
});

export const pickerSchema = z.object({
  q: z.string().trim().max(100).default(""),
  page,
});
/** entry: projects a tag can be created in; filter: every visible project. */
export const projectPickerSchema = pickerSchema.extend({
  purpose: z.enum(["entry", "filter"]).default("entry"),
});
export const taskPickerSchema = pickerSchema.extend({ projectId: uuid });
export const projectIdSchema = z.object({ projectId: uuid });
