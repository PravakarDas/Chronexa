// Projects: configurable statuses, the project record, employee assignments,
// Zoho application selections, status history, pricing terms and external
// links. Every project belongs to exactly one client, for ever.
//
// Database rules (migration 0007, docs/DATABASE.md):
// - `project.code` comes from `project_code_seq` through
//   chronexa_next_project_code() (PRJ-00001 … PRJ-99999, PRJ-100000 …), is
//   unique, and never changes. `id`, `code`, `client_id` and `created_at`
//   never change (guard trigger).
// - A project's status category is copied from its status through the
//   composite foreign key (status_id, status_category) → project_status
//   (id, category). Categories never change, so the copy is always right and
//   row CHECKs can use it (completion and cancellation columns, archiving
//   only closed projects).
// - A status that is inactive cannot be newly chosen; the status row is
//   locked FOR SHARE when chosen, so a concurrent deactivation waits.
// - New projects need an active, non-archived client; reopening needs the
//   same. Projects of an archived client, and archived projects, are
//   read-only together with every child row (assignments, pricing, links,
//   Zoho applications). One exception (migration 0016): an archived project
//   can be hidden from the client portal. Triggers lock the client, then the project, FOR
//   SHARE (the same order as the services).
// - Nothing here is deleted or truncated, except rows of
//   project_zoho_application (an association only; the reference item stays).
// - project_status_change is append-only and written by a trigger whenever a
//   project's status changes, with the category snapshot of both sides.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgEnum,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { referenceItem } from "../reference-data/schema";

// ---------------------------------------------------------------- enums

/**
 * Stable system categories. Business behaviour depends only on these, never
 * on a status label:
 *   open, on_hold         → the project is open (blocks client archive)
 *   completed, cancelled  → the project is closed (may be archived)
 */
export const projectStatusCategory = pgEnum("project_status_category", [
  "open",
  "on_hold",
  "completed",
  "cancelled",
]);
export type ProjectStatusCategory =
  (typeof projectStatusCategory.enumValues)[number];

export const projectPriority = pgEnum("project_priority", [
  "low",
  "medium",
  "high",
  "urgent",
]);
export type ProjectPriority = (typeof projectPriority.enumValues)[number];

/**
 * Commercial basis of a project. Free client work, internal company work and
 * non-billable work stay distinguishable for future reports.
 */
export const projectPricingModel = pgEnum("project_pricing_model", [
  "fixed",
  "hourly",
  "task_based",
  "monthly",
  "free",
  "internal",
  "non_billable",
]);
export type ProjectPricingModel =
  (typeof projectPricingModel.enumValues)[number];

/** Explicit client visibility of projects and their content. */
export const recordVisibility = pgEnum("record_visibility", [
  "internal",
  "client_visible",
]);
export type RecordVisibility = (typeof recordVisibility.enumValues)[number];

// Fixed palette (no free-form colours: no CSS injection, consistent with the
// black-and-white design). Must match project_status_color_ck below; a test
// checks the two against the database.
export const STATUS_COLOR_VALUES = [
  "gray",
  "blue",
  "teal",
  "green",
  "amber",
  "orange",
  "red",
  "purple",
] as const;

// Owned by project.code (migration 0007), so test resets restart it. Gaps are
// normal (rolled-back inserts); numbers are never reused.
export const projectCodeSeq = pgSequence("project_code_seq", {
  startWith: 1,
  increment: 1,
  minValue: 1,
  cache: 1,
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

export const ZOHO_APPLICATION_CATEGORY = "zoho_application";

// ---------------------------------------------------------------- statuses

export const projectStatus = pgTable(
  "project_status",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    label: varchar("label", { length: 60 }).notNull(),
    // Never changes after creation (guard trigger).
    category: projectStatusCategory("category").notNull(),
    color: varchar("color", { length: 20 }).default("gray").notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    // Exactly one default status, active and in the open category (unique
    // index + checks + deferred trigger).
    isDefault: boolean("is_default").default(false).notNull(),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    // Target of project (status_id, status_category).
    unique("project_status_id_category_uq").on(t.id, t.category),
    uniqueIndex("project_status_label_lower_uq").on(sql`lower(${t.label})`),
    uniqueIndex("project_status_default_uq")
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
    index("project_status_sort_idx").on(t.sortOrder),
    check(
      "project_status_label_not_blank_ck",
      sql`length(trim(${t.label})) > 0`,
    ),
    check(
      "project_status_color_ck",
      sql`${t.color} in ('gray', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'purple')`,
    ),
    check(
      "project_status_sort_order_ck",
      sql`${t.sortOrder} between -100000 and 100000`,
    ),
    check(
      "project_status_default_active_ck",
      sql`not ${t.isDefault} or (${t.isActive} and ${t.category} = 'open')`,
    ),
    check("project_status_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- projects

export const project = pgTable(
  "project",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Generated by the database; never supplied or changed by the app.
    code: varchar("code", { length: 20 })
      .notNull()
      .unique()
      .default(sql`chronexa_next_project_code()`),
    name: varchar("name", { length: 200 }).notNull(),
    // Never changes (guard trigger).
    clientId: uuid("client_id")
      .notNull()
      .references(() => client.id, { onDelete: "restrict" }),
    // Responsible employee; defines the "own" record scope.
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    statusId: uuid("status_id").notNull(),
    // Copy of the status category, kept right by the composite foreign key.
    statusCategory: projectStatusCategory("status_category").notNull(),
    priority: projectPriority("priority").default("medium").notNull(),
    // Markdown (rendered without raw HTML). Never written to the audit log.
    description: text("description"),
    // Markdown meant for the client (future portal). Never audited as text.
    clientNotes: text("client_notes"),
    // Protected field group projects.internal_notes. Never audited as text,
    // never selected by future client-portal endpoints.
    internalNotes: text("internal_notes"),
    marketplaceId: uuid("marketplace_id"),
    marketplaceCategory: varchar("marketplace_category", { length: 40 })
      .default("marketplace")
      .notNull(),
    plannedStartDate: date("planned_start_date", { mode: "string" }),
    deadline: date("deadline", { mode: "string" }),
    // Set exactly while the status category is `completed`.
    actualCompletionDate: date("actual_completion_date", { mode: "string" }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: uuid("completed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Set exactly while the status category is `cancelled`.
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Protected field group projects.internal_notes; never audited as text.
    cancellationReason: varchar("cancellation_reason", { length: 1000 }),
    // Client portal visibility. An archived project can only be hidden
    // (guard trigger, migration 0016).
    visibility: recordVisibility("visibility").default("internal").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedBy: uuid("archived_by").references(() => user.id, {
      onDelete: "set null",
    }),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    foreignKey({
      name: "project_status_fk",
      columns: [t.statusId, t.statusCategory],
      foreignColumns: [projectStatus.id, projectStatus.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "project_marketplace_fk",
      columns: [t.marketplaceId, t.marketplaceCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    index("project_client_idx").on(t.clientId),
    index("project_client_name_lower_idx").on(
      t.clientId,
      sql`lower(${t.name})`,
    ),
    index("project_owner_idx").on(t.ownerUserId),
    index("project_status_idx").on(t.statusId),
    index("project_archived_idx").on(t.archivedAt),
    index("project_deadline_idx").on(t.deadline),
    index("project_created_idx").on(t.createdAt),
    index("project_marketplace_idx").on(t.marketplaceId),
    // Open projects per client (client archive rule).
    index("project_open_client_idx")
      .on(t.clientId)
      .where(
        sql`${t.statusCategory} in ('open', 'on_hold') and ${t.archivedAt} is null`,
      ),
    check("project_code_format_ck", sql`${t.code} ~ '^PRJ-[0-9]{5,}$'`),
    check("project_name_not_blank_ck", sql`length(trim(${t.name})) > 0`),
    check(
      "project_marketplace_category_ck",
      sql`${t.marketplaceCategory} = 'marketplace'`,
    ),
    check(
      "project_dates_ck",
      sql`${t.deadline} is null or ${t.plannedStartDate} is null or ${t.deadline} >= ${t.plannedStartDate}`,
    ),
    check(
      "project_completed_ck",
      sql`(${t.statusCategory} = 'completed') = (${t.completedAt} is not null) and (${t.statusCategory} = 'completed') = (${t.actualCompletionDate} is not null)`,
    ),
    check(
      "project_cancelled_ck",
      sql`(${t.statusCategory} = 'cancelled') = (${t.cancelledAt} is not null) and (${t.cancellationReason} is null or ${t.statusCategory} = 'cancelled')`,
    ),
    check(
      "project_archived_closed_ck",
      sql`${t.archivedAt} is null or ${t.statusCategory} in ('completed', 'cancelled')`,
    ),
    check(
      "project_description_length_ck",
      sql`${t.description} is null or length(${t.description}) <= 20000`,
    ),
    check(
      "project_client_notes_length_ck",
      sql`${t.clientNotes} is null or length(${t.clientNotes}) <= 10000`,
    ),
    check(
      "project_internal_notes_length_ck",
      sql`${t.internalNotes} is null or length(${t.internalNotes}) <= 10000`,
    ),
    check(
      "project_cancellation_reason_not_blank_ck",
      sql`${t.cancellationReason} is null or length(trim(${t.cancellationReason})) > 0`,
    ),
    check("project_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- assignments

/**
 * One row per assignment period. Removing sets removed_at/removed_by once;
 * re-adding the employee creates a new row. Never deleted.
 */
export const projectAssignment = pgTable(
  "project_assignment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    assignedBy: uuid("assigned_by").references(() => user.id, {
      onDelete: "set null",
    }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedBy: uuid("removed_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    uniqueIndex("project_assignment_current_uq")
      .on(t.projectId, t.userId)
      .where(sql`${t.removedAt} is null`),
    // Record scope ("assigned") and the assignee filter.
    index("project_assignment_user_current_idx")
      .on(t.userId, t.projectId)
      .where(sql`${t.removedAt} is null`),
    index("project_assignment_project_idx").on(t.projectId),
    check(
      "project_assignment_removed_ck",
      sql`${t.removedAt} is null or ${t.removedAt} >= ${t.assignedAt}`,
    ),
  ],
);

// ---------------------------------------------------------------- Zoho apps

export const projectZohoApplication = pgTable(
  "project_zoho_application",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    referenceItemId: uuid("reference_item_id").notNull(),
    category: varchar("category", { length: 40 })
      .default(ZOHO_APPLICATION_CATEGORY)
      .notNull(),
    addedBy: uuid("added_by").references(() => user.id, {
      onDelete: "set null",
    }),
    addedAt: timestamp("added_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({
      name: "project_zoho_application_pk",
      columns: [t.projectId, t.referenceItemId],
    }),
    foreignKey({
      name: "project_zoho_application_item_fk",
      columns: [t.referenceItemId, t.category],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    index("project_zoho_application_item_idx").on(t.referenceItemId),
    check(
      "project_zoho_application_category_ck",
      sql`${t.category} = 'zoho_application'`,
    ),
  ],
);

// ---------------------------------------------------------------- history

/**
 * Append-only status history, written by the database whenever a project's
 * status changes (and once on creation). Categories are snapshots, so later
 * status configuration never changes what history means. The completion and
 * cancellation columns hold the values of the closed side of the change
 * (the new values when closing, the values being cleared when reopening).
 */
export const projectStatusChange = pgTable(
  "project_status_change",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    fromStatusId: uuid("from_status_id").references(() => projectStatus.id, {
      onDelete: "restrict",
    }),
    fromCategory: projectStatusCategory("from_category"),
    toStatusId: uuid("to_status_id")
      .notNull()
      .references(() => projectStatus.id, { onDelete: "restrict" }),
    toCategory: projectStatusCategory("to_category").notNull(),
    actualCompletionDate: date("actual_completion_date", { mode: "string" }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    // Protected field group projects.internal_notes.
    cancellationReason: varchar("cancellation_reason", { length: 1000 }),
    changedBy: uuid("changed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("project_status_change_project_idx").on(t.projectId, t.changedAt),
    check(
      "project_status_change_from_ck",
      sql`(${t.fromStatusId} is null) = (${t.fromCategory} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------- pricing

/**
 * Commercial terms (1:1, optional: a project may exist without them). Field
 * group projects.pricing; read only for actors who hold it. Amounts are
 * exact decimals stored as entered (no rounding); the service validates the
 * number of decimals against the currency's ISO 4217 minor units. A missing
 * amount means "not agreed yet", never zero.
 *
 *   fixed        agreed_amount = total project amount   (hourly_rate null)
 *   hourly       hourly_rate   = agreed hourly rate     (agreed_amount null)
 *   monthly      agreed_amount = agreed monthly amount  (hourly_rate null)
 *   task_based   priced per task later (both null)
 *   free         no charge (both null)
 *   internal     internal company work (both null)
 *   non_billable not charged to a client (both null)
 *
 * Payments, FX, fees, costs and profit belong to the Finance module.
 */
export const projectPricing = pgTable(
  "project_pricing",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => project.id, { onDelete: "restrict" }),
    pricingModel: projectPricingModel("pricing_model").notNull(),
    currencyCode: char("currency_code", { length: 3 }).default("USD").notNull(),
    agreedAmount: numeric("agreed_amount", { precision: 19, scale: 4 }),
    hourlyRate: numeric("hourly_rate", { precision: 19, scale: 4 }),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    check(
      "project_pricing_currency_format_ck",
      sql`${t.currencyCode} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "project_pricing_amounts_positive_ck",
      sql`(${t.agreedAmount} is null or ${t.agreedAmount} > 0) and (${t.hourlyRate} is null or ${t.hourlyRate} > 0)`,
    ),
    check(
      "project_pricing_model_fields_ck",
      sql`case ${t.pricingModel}
        when 'fixed' then ${t.hourlyRate} is null
        when 'monthly' then ${t.hourlyRate} is null
        when 'hourly' then ${t.agreedAmount} is null
        else ${t.agreedAmount} is null and ${t.hourlyRate} is null
      end`,
    ),
    check("project_pricing_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- links

/** External links (http/https only). Removed links are kept (removed_at). */
export const projectLink = pgTable(
  "project_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    title: varchar("title", { length: 200 }).notNull(),
    url: varchar("url", { length: 2048 }).notNull(),
    visibility: recordVisibility("visibility").default("internal").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedBy: uuid("removed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [
    index("project_link_project_idx").on(t.projectId, t.removedAt),
    check("project_link_title_not_blank_ck", sql`length(trim(${t.title})) > 0`),
    // No credentials (user:pass@) and no spaces; the service parses the URL
    // as well.
    check(
      "project_link_url_format_ck",
      sql`${t.url} ~* '^https?://[^[:space:]/?#@]+([/?#][^[:space:]]*)?$'`,
    ),
    check("project_link_version_ck", sql`${t.version} >= 1`),
  ],
);
