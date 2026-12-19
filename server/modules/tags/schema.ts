// Zoho tags and commissions (Day 10). Plan and approved decisions:
// docs/plans/zoho-tags-commission.md. Rules: docs/BUSINESS_RULES.md ("Tags").
//
// Storage rules:
// - Commission amounts are whole USD cents in numeric(19,4); no other
//   currency, no percentages, never a float.
// - Commissions are an append-only ledger: a commission row with one share
//   per developer, and at most one reversal row that mirrors it. Nothing is
//   updated or deleted; a correction is a reversal plus a linked replacement.
// - A tag is Tagged exactly while it has one commission that is not reversed.
// - Rates are dated, immutable rows; a later row supersedes an earlier one
//   only from its own date on, so past dates keep their rate.
//
// Database guards (migration 0015, custom SQL; docs/DATABASE.md "Tags")
// enforce all of this for every caller.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { employee } from "../access/schema";
import { project } from "../projects/schema";
import { referenceItem } from "../reference-data/schema";
import { task } from "../tasks/schema";

export const tagStatus = pgEnum("tag_status", [
  "pending",
  "tagged",
  "tagged_before",
  "rejected",
  "disassociated",
]);
export type TagStatus = (typeof tagStatus.enumValues)[number];

export const tagCommissionKind = pgEnum("tag_commission_kind", [
  "commission",
  "reversal",
]);

/** Why a ledger row exists. `corrected` is on a reversal and its replacement. */
export const tagCommissionCause = pgEnum("tag_commission_cause", [
  "tagged",
  "corrected",
  "undone",
  "disassociated",
]);
export type TagCommissionCause = (typeof tagCommissionCause.enumValues)[number];

const money = (name: string) => numeric(name, { precision: 19, scale: 4 });
const by = (name: string) =>
  uuid(name).references(() => user.id, { onDelete: "set null" });
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).defaultNow().notNull();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).defaultNow().notNull();
const zohoCategory = () =>
  varchar("zoho_application_category", { length: 40 })
    .default("zoho_application")
    .notNull();

export const tag = pgTable(
  "tag",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Never changed (guard trigger). The client is the project's client.
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    taskId: uuid("task_id"),
    // Lower-cased. Deliberately not linked to a client contact.
    customerEmail: varchar("customer_email", { length: 254 }).notNull(),
    zohoApplicationId: uuid("zoho_application_id").notNull(),
    zohoApplicationCategory: zohoCategory(),
    status: tagStatus("status").default("pending").notNull(),
    // Company dates. status_date is when the current status took effect;
    // tag_status_change keeps every earlier one with its recorded time.
    requestedOn: date("requested_on", { mode: "string" }).notNull(),
    statusDate: date("status_date", { mode: "string" }).notNull(),
    // Internal text; never written to the audit log.
    statusReason: varchar("status_reason", { length: 500 }),
    notes: varchar("notes", { length: 2000 }),
    clientRequestId: uuid("client_request_id").notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    version: integer("version").default(1).notNull(),
    createdBy: by("created_by"),
    updatedBy: by("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "tag_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "tag_zoho_application_fk",
      columns: [t.zohoApplicationId, t.zohoApplicationCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    // Company-wide: one customer earns one commission per application.
    uniqueIndex("tag_customer_tagged_uq")
      .on(t.customerEmail, t.zohoApplicationId)
      .where(sql`${t.status} = 'tagged'`),
    uniqueIndex("tag_project_pending_uq")
      .on(t.projectId, t.customerEmail, t.zohoApplicationId)
      .where(sql`${t.status} = 'pending'`),
    uniqueIndex("tag_request_uq").on(t.createdBy, t.clientRequestId),
    index("tag_project_status_idx").on(t.projectId, t.status),
    index("tag_customer_idx").on(t.customerEmail, t.zohoApplicationId),
    index("tag_requested_idx").on(t.requestedOn),
    index("tag_task_idx").on(t.taskId),
    check(
      "tag_category_ck",
      sql`${t.zohoApplicationCategory} = 'zoho_application'`,
    ),
    check(
      "tag_email_ck",
      sql`${t.customerEmail} = lower(trim(${t.customerEmail})) and ${t.customerEmail} ~ '^[^[:space:]@]+@[^[:space:]@]+$'`,
    ),
    // A pending tag may have been reopened, or re-dated before tagging.
    check(
      "tag_dates_ck",
      sql`${t.status} = 'pending' or ${t.statusDate} >= ${t.requestedOn}`,
    ),
    check(
      "tag_reason_ck",
      sql`(${t.status} not in ('rejected', 'disassociated') or ${t.statusReason} is not null)
        and (${t.statusReason} is null or length(trim(${t.statusReason})) > 0)`,
    ),
    check(
      "tag_notes_ck",
      sql`${t.notes} is null or length(trim(${t.notes})) > 0`,
    ),
    check("tag_request_hash_ck", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    check("tag_version_ck", sql`${t.version} >= 1`),
  ],
);

/** Append-only status history, written only by a SECURITY DEFINER trigger. */
export const tagStatusChange = pgTable(
  "tag_status_change",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tag.id, { onDelete: "restrict" }),
    fromStatus: tagStatus("from_status"),
    toStatus: tagStatus("to_status").notNull(),
    /** When it took effect (company date); changed_at is when it was recorded. */
    effectiveOn: date("effective_on", { mode: "string" }).notNull(),
    reason: varchar("reason", { length: 500 }),
    changedBy: by("changed_by"),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("tag_status_change_tag_idx").on(t.tagId, t.changedAt)],
);

/**
 * The developers selected now. Free to change while Pending; while Tagged
 * they equal the shares of the commission in force (checked at commit).
 */
export const tagDeveloper = pgTable(
  "tag_developer",
  {
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tag.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
  },
  (t) => [
    primaryKey({ name: "tag_developer_pk", columns: [t.tagId, t.userId] }),
    index("tag_developer_user_idx").on(t.userId),
  ],
);

/**
 * Commission rates. zoho_application_id null = the global default; amount
 * null = the rate is retired from this date (an application then uses the
 * global default). On a date, the latest row starting on or before it wins.
 * Immutable; an incorrect row is voided (as if it never existed).
 */
export const tagCommissionRule = pgTable(
  "tag_commission_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    zohoApplicationId: uuid("zoho_application_id"),
    zohoApplicationCategory: zohoCategory(),
    amount: money("amount"),
    effectiveFrom: date("effective_from", { mode: "string" }).notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: by("voided_by"),
    voidReason: varchar("void_reason", { length: 500 }),
    version: integer("version").default(1).notNull(),
    createdBy: by("created_by"),
    updatedBy: by("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "tag_commission_rule_zoho_application_fk",
      columns: [t.zohoApplicationId, t.zohoApplicationCategory],
      foreignColumns: [referenceItem.id, referenceItem.category],
    }).onDelete("restrict"),
    // Null-safe: one global row per date, one per application and date.
    uniqueIndex("tag_commission_rule_active_uq")
      .on(
        sql`coalesce(${t.zohoApplicationId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        t.effectiveFrom,
      )
      .where(sql`${t.voidedAt} is null`),
    check(
      "tag_commission_rule_category_ck",
      sql`${t.zohoApplicationCategory} = 'zoho_application'`,
    ),
    check(
      "tag_commission_rule_amount_ck",
      sql`${t.amount} is null or (${t.amount} >= 0 and ${t.amount} = round(${t.amount}, 2))`,
    ),
    check(
      "tag_commission_rule_void_ck",
      sql`(${t.voidedAt} is null) = (${t.voidReason} is null) and (${t.voidReason} is null or length(trim(${t.voidReason})) > 0)`,
    ),
    check("tag_commission_rule_version_ck", sql`${t.version} >= 1`),
  ],
);

/** The commission ledger (append-only). Reversals are negative. */
export const tagCommission = pgTable(
  "tag_commission",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tag.id, { onDelete: "restrict" }),
    kind: tagCommissionKind("kind").notNull(),
    cause: tagCommissionCause("cause").notNull(),
    // The immutable rule used: with `amount`, the rate snapshot.
    ruleId: uuid("rule_id")
      .notNull()
      .references(() => tagCommissionRule.id, { onDelete: "restrict" }),
    amount: money("amount").notNull(),
    // The date reports use: the tagged date, kept by corrections; a
    // disassociation has its own date. created_at is the recorded time.
    entryDate: date("entry_date", { mode: "string" }).notNull(),
    reversesId: uuid("reverses_id"),
    replacesId: uuid("replaces_id"),
    // Reversals: internal text; never written to the audit log.
    reason: varchar("reason", { length: 500 }),
    createdBy: by("created_by"),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "tag_commission_reverses_fk",
      columns: [t.reversesId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "tag_commission_replaces_fk",
      columns: [t.replacesId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    // Reversed at most once, replaced at most once (nulls are distinct).
    unique("tag_commission_reverses_uq").on(t.reversesId),
    unique("tag_commission_replaces_uq").on(t.replacesId),
    index("tag_commission_tag_idx").on(t.tagId),
    index("tag_commission_date_idx").on(t.entryDate),
    check(
      "tag_commission_kind_ck",
      sql`case ${t.kind}
        when 'commission' then ${t.amount} >= 0 and ${t.reversesId} is null and ${t.reason} is null
          and ${t.cause} in ('tagged', 'corrected')
          and (${t.cause} = 'corrected') = (${t.replacesId} is not null)
        else ${t.amount} <= 0 and ${t.reversesId} is not null and ${t.replacesId} is null
          and ${t.cause} <> 'tagged'
          and ${t.reason} is not null and length(trim(${t.reason})) > 0
      end`,
    ),
    check("tag_commission_cents_ck", sql`${t.amount} = round(${t.amount}, 2)`),
  ],
);

/** One developer's part of a ledger row (append-only, same sign). */
export const tagCommissionShare = pgTable(
  "tag_commission_share",
  {
    commissionId: uuid("commission_id")
      .notNull()
      .references(() => tagCommission.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    amount: money("amount").notNull(),
  },
  (t) => [
    primaryKey({
      name: "tag_commission_share_pk",
      columns: [t.commissionId, t.userId],
    }),
    index("tag_commission_share_user_idx").on(t.userId),
  ],
);
