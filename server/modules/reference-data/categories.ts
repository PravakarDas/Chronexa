// Reference-data categories. Pure data: safe in client components.
//
// To add a category (for example payment methods, Zoho applications or
// project categories) when its module is built: add an entry here, refer to
// it from that module's table with a category-pinned composite foreign key
// (see server/modules/clients/schema.ts), and add tests. No other change to
// the reference-data service or page is needed. Do not add categories for
// modules that do not exist yet.
export const REFERENCE_CATEGORIES = {
  marketplace: {
    label: "Marketplaces",
    singular: "Marketplace",
    description:
      "Where a client came from, such as a marketplace or another source.",
  },
  contact_channel: {
    label: "Contact channels",
    singular: "Contact channel",
    description: "How a client prefers to be contacted.",
  },
  // Projects (migration 0007): a project may use several applications.
  // Starts empty; administrators add the names.
  zoho_application: {
    label: "Zoho applications",
    singular: "Zoho application",
    description: "Zoho products a project works with.",
  },
  // Finance (migration 0014): how a payment was received. Starts empty.
  payment_method: {
    label: "Payment methods",
    singular: "Payment method",
    description:
      "How payments are received, such as a bank or a payment service.",
  },
} as const;

export type ReferenceCategory = keyof typeof REFERENCE_CATEGORIES;

export const REFERENCE_CATEGORY_KEYS = Object.keys(
  REFERENCE_CATEGORIES,
) as ReferenceCategory[];

export function isReferenceCategory(v: unknown): v is ReferenceCategory {
  return typeof v === "string" && Object.hasOwn(REFERENCE_CATEGORIES, v);
}
