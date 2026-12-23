// Input validation for projects, statuses, assignments, pricing and links.
// Shapes only; authorization, field permissions and business rules live in
// the services. Empty optional fields become null.
//
// Updates are partial: a property that is absent from the input (or
// undefined) is left unchanged, so a form that cannot show a protected field
// simply does not send it (presentKeys()).
import { z } from "zod";
import { optionalDateSchema } from "@/lib/validation/common";
import { isCurrencyCode } from "@/lib/currency";
import {
  CANCELLATION_REASON_MAX,
  CLIENT_NOTES_MAX,
  DUPLICATE_COPY_OPTIONS,
  DESCRIPTION_MAX,
  INTERNAL_NOTES_MAX,
  PRICING_MODELS,
  PRIORITIES,
  STATUS_CATEGORIES,
  STATUS_COLORS,
} from "./constants";

export { presentKeys } from "../clients/validation";

const uuid = z.string().uuid();
const version = z.number().int().min(1);

// Names and labels: no control characters or angle brackets.
const NAME_RE = /^[^\p{C}<>]+$/u;
// Multi-line text and Markdown: printable characters, tabs and line breaks.
const MULTILINE_RE = /^(?:[^\p{Cc}]|\n|\t)*$/u;

export const projectNameSchema = z
  .string()
  .trim()
  .min(1, "Enter the project name.")
  .max(200, "Name must be at most 200 characters.")
  .regex(NAME_RE, "Name contains characters that are not allowed.");

/**
 * Multi-line text (plain or Markdown) that must be sent; null or blank text
 * means none. Markdown is stored as typed and rendered without raw HTML,
 * images or unsafe links (see
 * features/projects/components/markdown.tsx); nothing here is executed.
 */
export function nullableMultiline(max: number, label: string) {
  return z
    .union([z.string(), z.null()])
    .transform((v) => (v === null ? null : v.replace(/\r\n?/g, "\n").trim()))
    .transform((v) => (v === "" ? null : v))
    .pipe(
      z
        .string()
        .max(max, `${label} must be at most ${max} characters.`)
        .regex(
          MULTILINE_RE,
          `${label} contains characters that are not allowed.`,
        )
        .nullable(),
    );
}

/** The same, and absent counts as none (see presentKeys() for updates). */
export function optionalMultiline(max: number, label: string) {
  return z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => v ?? null)
    .pipe(nullableMultiline(max, label));
}

const optionalId = z
  .union([uuid, z.literal(""), z.null()])
  .optional()
  .transform((v) => (v ? v : null));

const idList = z
  .array(uuid)
  .max(50, "Choose at most 50 items.")
  .transform((ids) => [...new Set(ids)]);

const datesInOrder = (d: {
  plannedStartDate?: string | null;
  deadline?: string | null;
}) => !d.plannedStartDate || !d.deadline || d.deadline >= d.plannedStartDate;
const DATES_MESSAGE = {
  message: "The deadline cannot be before the planned start date.",
  path: ["deadline"],
};

export const VISIBILITIES = ["internal", "client_visible"] as const;

/** Project properties a form may send (in form order). */
export const projectFieldShape = {
  name: projectNameSchema,
  description: optionalMultiline(DESCRIPTION_MAX, "Description"),
  clientNotes: optionalMultiline(CLIENT_NOTES_MAX, "Client-visible notes"),
  internalNotes: optionalMultiline(INTERNAL_NOTES_MAX, "Internal notes"),
  ownerUserId: optionalId,
  priority: z.enum(PRIORITIES, {
    message: "Choose a priority.",
  }),
  marketplaceId: optionalId,
  plannedStartDate: optionalDateSchema,
  deadline: optionalDateSchema,
  zohoApplicationIds: idList,
  visibility: z.enum(VISIBILITIES, { message: "Choose a visibility." }),
};
export type ProjectField = keyof typeof projectFieldShape;

export const PROJECT_FIELDS = [
  "name",
  "description",
  "clientNotes",
  "internalNotes",
  "ownerUserId",
  "priority",
  "marketplaceId",
  "plannedStartDate",
  "deadline",
  "zohoApplicationIds",
  "visibility",
] as const satisfies readonly ProjectField[];

export const createProjectSchema = z
  .object({
    clientId: uuid,
    name: projectFieldShape.name,
    description: projectFieldShape.description,
    clientNotes: projectFieldShape.clientNotes,
    internalNotes: projectFieldShape.internalNotes,
    ownerUserId: projectFieldShape.ownerUserId,
    priority: projectFieldShape.priority.optional().default("medium"),
    marketplaceId: projectFieldShape.marketplaceId,
    plannedStartDate: projectFieldShape.plannedStartDate,
    deadline: projectFieldShape.deadline,
    zohoApplicationIds: idList.optional().default([]),
    /** client_visible needs projects.manage_visibility. */
    visibility: projectFieldShape.visibility.optional().default("internal"),
    /** Set after the user confirmed a possible-duplicate warning. */
    confirmDuplicate: z.boolean().optional().default(false),
  })
  .refine(datesInOrder, DATES_MESSAGE);

export const updateProjectSchema = z.object({
  projectId: uuid,
  expectedVersion: version,
  name: projectFieldShape.name.optional(),
  description: projectFieldShape.description,
  clientNotes: projectFieldShape.clientNotes,
  internalNotes: projectFieldShape.internalNotes,
  ownerUserId: projectFieldShape.ownerUserId,
  priority: projectFieldShape.priority.optional(),
  marketplaceId: projectFieldShape.marketplaceId,
  plannedStartDate: projectFieldShape.plannedStartDate,
  deadline: projectFieldShape.deadline,
  zohoApplicationIds: idList.optional(),
  visibility: projectFieldShape.visibility.optional(),
  confirmDuplicate: z.boolean().optional().default(false),
});

export const projectIdSchema = uuid;

export const projectRefSchema = z.object({
  projectId: uuid,
  expectedVersion: version,
});

/** Showing a project in the client portal or hiding it (nothing else). */
export const setProjectVisibilitySchema = projectRefSchema.extend({
  visibility: projectFieldShape.visibility,
});

export const changeStatusSchema = z.object({
  projectId: uuid,
  expectedVersion: version,
  statusId: uuid,
  /** Completion date when moving to a completed status (default: today). */
  completionDate: optionalDateSchema,
  /** Optional reason when cancelling (protected internal field). */
  cancellationReason: optionalMultiline(
    CANCELLATION_REASON_MAX,
    "Cancellation reason",
  ),
  /**
   * Cancelling a project with open tasks or milestones (C5): the counts the
   * user confirmed (accepted only from users who can see all that work), or
   * the opaque confirmation token from the previous refusal (any user).
   * Without a matching confirmation nothing changes.
   */
  confirmedOpenTasks: z.number().int().min(0).max(1_000_000).optional(),
  confirmedOpenMilestones: z.number().int().min(0).max(1_000_000).optional(),
  cancellationConfirmation: z.string().min(1).max(200).optional(),
});

export const completionDateSchema = z.object({
  projectId: uuid,
  expectedVersion: version,
  /** Required: the shared optional date rules, then "empty" is refused. */
  completionDate: optionalDateSchema.transform((v, ctx) => {
    if (v === null) {
      ctx.addIssue({ code: "custom", message: "Enter the completion date." });
      return z.NEVER;
    }
    return v;
  }),
});

// ---------------------------------------------------------------- assignments

export const addAssignmentSchema = z.object({
  projectId: uuid,
  userId: uuid,
});

export const removeAssignmentSchema = z.object({
  projectId: uuid,
  assignmentId: uuid,
});

// ---------------------------------------------------------------- pricing

/** Amounts are decimal strings, checked against the currency in the service. */
const amountInput = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()))
  .refine((v) => v === null || v.length <= 40, {
    message: "The amount is too long.",
  });

export const setPricingSchema = z.object({
  projectId: uuid,
  /** Version of the current pricing, or null when the project has none yet. */
  expectedPricingVersion: version.nullable(),
  pricingModel: z.enum(PRICING_MODELS, {
    message: "Choose a pricing model.",
  }),
  currencyCode: z
    .string()
    .trim()
    .toUpperCase()
    .refine(isCurrencyCode, { message: "Choose a valid currency." }),
  agreedAmount: amountInput,
  hourlyRate: amountInput,
});

// ---------------------------------------------------------------- links

/**
 * http(s) only, no credentials in the URL, no spaces. Never fetched by the
 * server. A bare domain gets https:// added.
 */
export const linkUrlSchema = z
  .string()
  .trim()
  .min(1, "Enter the link address.")
  .transform((v) => (!/^[a-z][a-z0-9+.-]*:/i.test(v) ? `https://${v}` : v))
  .refine(
    (v) => {
      if (v.length > 2048 || /\s/.test(v)) return false;
      try {
        const u = new URL(v);
        return (
          (u.protocol === "http:" || u.protocol === "https:") &&
          u.hostname.length > 0 &&
          u.username === "" &&
          u.password === "" &&
          !/^https?:\/\/[^/?#]*@/i.test(v)
        );
      } catch {
        return false;
      }
    },
    {
      message:
        "Enter an http or https address such as https://example.com (no passwords in links).",
    },
  );

export const linkTitleSchema = z
  .string()
  .trim()
  .min(1, "Enter a title.")
  .max(200, "Title must be at most 200 characters.")
  .regex(NAME_RE, "Title contains characters that are not allowed.");

export const addLinkSchema = z.object({
  projectId: uuid,
  title: linkTitleSchema,
  url: linkUrlSchema,
  visibility: z.enum(VISIBILITIES, {
    message: "Choose internal or client-visible.",
  }),
});

export const updateLinkSchema = z.object({
  linkId: uuid,
  expectedVersion: version,
  title: linkTitleSchema.optional(),
  url: linkUrlSchema.optional(),
  visibility: z.enum(VISIBILITIES).optional(),
});

export const linkRefSchema = z.object({
  linkId: uuid,
  expectedVersion: version,
});

// ---------------------------------------------------------------- statuses

export const statusLabelSchema = z
  .string()
  .trim()
  .min(1, "Enter a label.")
  .max(60, "Label must be at most 60 characters.")
  .regex(NAME_RE, "Label contains characters that are not allowed.");

const colorSchema = z.enum(STATUS_COLORS, { message: "Choose a colour." });

export const createStatusSchema = z.object({
  label: statusLabelSchema,
  category: z.enum(STATUS_CATEGORIES, {
    message: "Choose a category.",
  }),
  color: colorSchema.optional().default("gray"),
});

export const updateStatusSchema = z.object({
  statusId: uuid,
  expectedVersion: version,
  label: statusLabelSchema.optional(),
  color: colorSchema.optional(),
});

export const statusRefSchema = z.object({
  statusId: uuid,
  expectedVersion: version,
});

export const reorderStatusesSchema = z.object({
  orderedIds: z.array(uuid).min(1).max(200),
});

// ---------------------------------------------------------------- lists

export const PROJECT_ARCHIVE_FILTERS = ["current", "archived", "all"] as const;
export const DEADLINE_FILTERS = ["overdue", "week", "month", "none"] as const;
export const PROJECT_SORTS = [
  "updatedAt",
  "createdAt",
  "code",
  "name",
  "client",
  "deadline",
  "plannedStartDate",
  "priority",
  "status",
] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number];

export const listProjectsSchema = z.object({
  search: z.string().trim().max(100).optional(),
  archive: z.enum(PROJECT_ARCHIVE_FILTERS).optional().default("current"),
  clientId: uuid.optional(),
  statusId: uuid.optional(),
  category: z.enum(STATUS_CATEGORIES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  ownerUserId: uuid.optional(),
  assigneeUserId: uuid.optional(),
  zohoApplicationId: uuid.optional(),
  marketplaceId: uuid.optional(),
  deadline: z.enum(DEADLINE_FILTERS).optional(),
  sort: z.enum(PROJECT_SORTS).optional().default("updatedAt"),
  dir: z.enum(["asc", "desc"]).optional().default("desc"),
  page: z.number().int().min(1).max(10_000).optional().default(1),
});
export type ListProjectsInput = z.input<typeof listProjectsSchema>;

export const kanbanSchema = listProjectsSchema.omit({
  archive: true,
  sort: true,
  dir: true,
  page: true,
  statusId: true,
  category: true,
});

export const activityListSchema = z.object({
  projectId: uuid,
  page: z.number().int().min(1).max(10_000).default(1),
});

export const duplicateCheckSchema = z.object({
  clientId: uuid,
  name: projectNameSchema,
  excludeProjectId: uuid.optional(),
});

// ---------------------------------------------------------------- duplicate

// Copy options live in constants.ts (client-safe); re-exported here.
export {
  CLIENT_SPECIFIC_COPY_OPTIONS,
  DUPLICATE_COPY_OPTIONS,
  type DuplicateCopyOption,
} from "./constants";

export const duplicateProjectSchema = z.object({
  sourceProjectId: uuid,
  clientId: uuid,
  name: projectNameSchema,
  /** Nothing is copied unless selected here. */
  copy: z
    .array(z.enum(DUPLICATE_COPY_OPTIONS))
    .max(DUPLICATE_COPY_OPTIONS.length)
    .optional()
    .default([])
    .transform((v) => [...new Set(v)]),
  /** Required to copy client-specific content to a different client. */
  confirmCrossClientCopy: z.boolean().optional().default(false),
  confirmDuplicate: z.boolean().optional().default(false),
});
