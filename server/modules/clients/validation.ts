// Input validation for clients and contacts. Shapes only; authorization,
// field permissions and business rules are in the services. Empty optional
// fields become null.
//
// Updates are partial: a property that is absent from the input (or
// undefined) is left unchanged, so a form that cannot show a protected field
// simply does not send it. Use presentKeys() on the raw input to find which
// properties were sent; parsed values of absent properties are ignored.
import { z } from "zod";
import {
  LABEL_RE,
  emailAddressSchema,
  optionalDateSchema,
  optionalText,
  personNameSchema,
  phoneSchema,
} from "@/lib/validation/common";

const uuid = z.string().uuid();

export const CLIENT_TYPES = ["individual", "company"] as const;

// Client names: companies use digits and punctuation. No control characters
// or angle brackets.
const CLIENT_NAME_RE = /^[^\p{C}<>]+$/u;
// Multi-line free text: printable characters and line breaks only.
const MULTILINE_RE = /^(?:[^\p{Cc}]|\n)*$/u;

export const clientNameSchema = z
  .string()
  .trim()
  .min(1, "Enter the client's name.")
  .max(200, "Name must be at most 200 characters.")
  .regex(CLIENT_NAME_RE, "Name contains characters that are not allowed.");

function optionalMultiline(max: number, label: string) {
  return z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (v == null ? null : v.replace(/\r\n?/g, "\n").trim()))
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

/** http(s) URL; a bare domain gets https:// added. */
export const websiteSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (v == null ? null : v.trim()))
  .transform((v) => (v === "" ? null : v))
  .transform((v) =>
    v !== null && !/^[a-z][a-z0-9+.-]*:/i.test(v) ? `https://${v}` : v,
  )
  .refine(
    (v) => {
      if (v === null) return true;
      if (v.length > 2048 || /\s/.test(v)) return false;
      try {
        const u = new URL(v);
        return (
          (u.protocol === "http:" || u.protocol === "https:") &&
          u.hostname.includes(".")
        );
      } catch {
        return false;
      }
    },
    { message: "Enter a website such as https://example.com." },
  );

export const countryCodeSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) =>
    v == null || v.trim() === "" ? null : v.trim().toUpperCase(),
  )
  .refine((v) => v === null || /^[A-Z]{2}$/.test(v), {
    message: "Choose a country from the list.",
  });

const optionalId = z
  .union([uuid, z.literal(""), z.null()])
  .optional()
  .transform((v) => (v ? v : null));

export const industrySchema = optionalText(
  100,
  "Industry",
  LABEL_RE,
  "Industry contains characters that are not allowed.",
);
export const addressSchema = optionalMultiline(1000, "Address");
export const internalNotesSchema = optionalMultiline(10_000, "Internal notes");

/** Client profile properties (all optional except type and name on create). */
export const clientFieldShape = {
  type: z.enum(CLIENT_TYPES, { message: "Choose individual or company." }),
  name: clientNameSchema,
  countryCode: countryCodeSchema,
  website: websiteSchema,
  industry: industrySchema,
  address: addressSchema,
  phone: phoneSchema,
  preferredChannelId: optionalId,
  marketplaceId: optionalId,
  internalNotes: internalNotesSchema,
  clientSince: optionalDateSchema,
  ownerUserId: optionalId,
};

export type ClientField = keyof typeof clientFieldShape;

/** Every client profile property, in form order. */
export const CLIENT_FIELDS = [
  "type",
  "name",
  "countryCode",
  "website",
  "industry",
  "address",
  "phone",
  "preferredChannelId",
  "marketplaceId",
  "internalNotes",
  "clientSince",
  "ownerUserId",
] as const satisfies readonly ClientField[];

export const contactFieldShape = {
  name: personNameSchema,
  // Normalised (trimmed, lower case) before saving; "" means none.
  email: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? null : v),
      emailAddressSchema.nullable().optional(),
    )
    .transform((v) => v ?? null),
  phone: phoneSchema,
  jobTitle: optionalText(
    100,
    "Job title",
    LABEL_RE,
    "Job title contains characters that are not allowed.",
  ),
};
export const CONTACT_FIELDS = ["name", "email", "phone", "jobTitle"] as const;
export type ContactField = (typeof CONTACT_FIELDS)[number];

const reachable = (c: { email: string | null; phone: string | null }) =>
  c.email !== null || c.phone !== null;
const REACHABLE_MESSAGE = {
  message: "Enter an email address or a phone number.",
  path: ["email"],
};

export const newContactSchema = z
  .object(contactFieldShape)
  .refine(reachable, REACHABLE_MESSAGE);

export const createClientSchema = z
  .object({
    ...clientFieldShape,
    /** Optional first contact; becomes the primary contact. */
    primaryContact: newContactSchema.nullable().optional(),
    /** Opt-in: grants the primary contact's email portal access. */
    enablePortal: z.boolean().optional().default(false),
    /** Set after the user confirmed a possible-duplicate warning. */
    confirmDuplicate: z.boolean().optional().default(false),
  })
  .refine((d) => !d.enablePortal || !!d.primaryContact?.email, {
    message: "The client portal needs a primary contact with an email address.",
    path: ["primaryContact", "email"],
  });

export const updateClientSchema = z.object({
  clientId: uuid,
  expectedVersion: z.number().int().min(1),
  type: clientFieldShape.type.optional(),
  name: clientFieldShape.name.optional(),
  // The remaining schemas already accept undefined.
  countryCode: clientFieldShape.countryCode,
  website: clientFieldShape.website,
  industry: clientFieldShape.industry,
  address: clientFieldShape.address,
  phone: clientFieldShape.phone,
  preferredChannelId: clientFieldShape.preferredChannelId,
  marketplaceId: clientFieldShape.marketplaceId,
  internalNotes: clientFieldShape.internalNotes,
  clientSince: clientFieldShape.clientSince,
  ownerUserId: clientFieldShape.ownerUserId,
  confirmDuplicate: z.boolean().optional().default(false),
});

export const clientRefSchema = z.object({
  clientId: uuid,
  expectedVersion: z.number().int().min(1),
});

export const clientIdSchema = uuid;

export const addContactSchema = z
  .object({ clientId: uuid, ...contactFieldShape })
  .refine(reachable, REACHABLE_MESSAGE);

export const updateContactSchema = z.object({
  contactId: uuid,
  expectedVersion: z.number().int().min(1),
  name: contactFieldShape.name.optional(),
  email: contactFieldShape.email,
  phone: contactFieldShape.phone,
  jobTitle: contactFieldShape.jobTitle,
});

export const contactRefSchema = z.object({
  contactId: uuid,
  expectedVersion: z.number().int().min(1),
});

export const deactivateContactSchema = contactRefSchema.extend({
  /** Required when the primary contact is deactivated and others remain. */
  successorContactId: uuid.optional(),
});

export const CLIENT_LIST_STATUSES = [
  "current",
  "active",
  "inactive",
  "archived",
  "all",
] as const;
export type ClientListStatus = (typeof CLIENT_LIST_STATUSES)[number];

export const CLIENT_SORTS = [
  "name",
  "code",
  "country",
  "clientSince",
  "createdAt",
] as const;
export type ClientSort = (typeof CLIENT_SORTS)[number];

export const listClientsSchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(CLIENT_LIST_STATUSES).optional().default("current"),
  countryCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  marketplaceId: uuid.optional(),
  type: z.enum(CLIENT_TYPES).optional(),
  sort: z.enum(CLIENT_SORTS).optional().default("name"),
  dir: z.enum(["asc", "desc"]).optional().default("asc"),
  page: z.number().int().min(1).max(10_000).optional().default(1),
});
export type ListClientsInput = z.input<typeof listClientsSchema>;

export const activityListSchema = z.object({
  clientId: uuid,
  page: z.number().int().min(1).max(10_000).default(1),
  /** Only portal events (the Portal tab). */
  portalOnly: z.boolean().optional().default(false),
});

export const duplicateCheckSchema = z.object({
  name: clientNameSchema,
  excludeClientId: uuid.optional(),
});

/** Keys of `fields` that are present (and not undefined) in a raw input. */
export function presentKeys<K extends string>(
  input: unknown,
  fields: readonly K[],
): K[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  return fields.filter((f) => Object.hasOwn(o, f) && o[f] !== undefined);
}

export type CreateClientInput = z.input<typeof createClientSchema>;
