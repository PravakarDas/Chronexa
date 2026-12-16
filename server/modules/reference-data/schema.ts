// Configurable reference data.
//
// - `country`: ISO 3166-1 alpha-2 countries, preloaded by migration 0005.
//   Administrators can activate or deactivate a country; codes and names are
//   standard data and are not edited in the application. Rows are never
//   deleted (guard trigger, and no DELETE privilege for the runtime role).
// - `reference_item`: small configurable lists, one table for every
//   category (see ./categories.ts). Business options such as marketplaces
//   and contact channels are created by administrators; nothing is seeded.
//   Items are deactivated or archived, never deleted.
//
// Records refer to a reference item through a composite foreign key
// (item id, category) whose category column is pinned by a CHECK constraint,
// so an item of the wrong category can never be stored (docs/DATABASE.md).
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

export const country = pgTable(
  "country",
  {
    // ISO 3166-1 alpha-2, upper case. Stable: never changed (guard trigger).
    code: char("code", { length: 2 }).primaryKey(),
    name: varchar("name", { length: 100 }).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    // Optimistic locking for activate/deactivate. Who changed a country is
    // recorded in the audit log (no user foreign key here, so resetting test
    // users never cascades into the preloaded list).
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("country_name_lower_uq").on(sql`lower(${t.name})`),
    check("country_code_format_ck", sql`${t.code} ~ '^[A-Z]{2}$'`),
    check("country_name_not_blank_ck", sql`length(trim(${t.name})) > 0`),
    check("country_version_ck", sql`${t.version} >= 1`),
  ],
);

export const referenceItem = pgTable(
  "reference_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Category key, validated against REFERENCE_CATEGORIES in code. Never
    // changed after creation (guard trigger).
    category: varchar("category", { length: 40 }).notNull(),
    label: varchar("label", { length: 100 }).notNull(),
    description: text("description"),
    sortOrder: integer("sort_order").default(0).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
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
    // Target of the category-pinned composite foreign keys.
    unique("reference_item_id_category_uq").on(t.id, t.category),
    uniqueIndex("reference_item_label_lower_uq").on(
      t.category,
      sql`lower(${t.label})`,
    ),
    index("reference_item_category_idx").on(t.category, t.sortOrder),
    check(
      "reference_item_category_format_ck",
      sql`${t.category} ~ '^[a-z][a-z0-9_]{0,39}$'`,
    ),
    check(
      "reference_item_label_not_blank_ck",
      sql`length(trim(${t.label})) > 0`,
    ),
    check(
      "reference_item_archived_inactive_ck",
      sql`${t.archivedAt} is null or ${t.isActive} = false`,
    ),
    check(
      "reference_item_sort_order_ck",
      sql`${t.sortOrder} between -100000 and 100000`,
    ),
    check("reference_item_version_ck", sql`${t.version} >= 1`),
  ],
);
