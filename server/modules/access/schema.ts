// Access-control tables: roles, role grants, employees and module settings.
// Better Auth's `user` table is referenced, never modified. Clients never get
// an `employee` row, so they can never hold staff permissions.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";

export const accessScope = pgEnum("access_scope", ["own", "assigned", "all"]);
// "invited": created by an administrator, invitation not yet accepted. Has no
// password and no access (only "active" employees pass loadActor()).
export const employeeStatus = pgEnum("employee_status", [
  "active",
  "inactive",
  "invited",
]);
export type EmployeeStatus = (typeof employeeStatus.enumValues)[number];

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

export const role = pgTable(
  "role",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Stable slug for seeds and the API. Never used for authorization.
    key: varchar("key", { length: 64 }).notNull().unique(),
    name: varchar("name", { length: 100 }).notNull(),
    description: text("description"),
    // The single Super Admin role: every permission, immutable.
    isProtected: boolean("is_protected").default(false).notNull(),
    // Seeded preset (shown with a badge); otherwise an ordinary role.
    isSystem: boolean("is_system").default(false).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedBy: uuid("archived_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Optimistic concurrency for the role editor.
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
    uniqueIndex("role_name_lower_uq").on(sql`lower(${t.name})`),
    uniqueIndex("role_single_protected_uq")
      .on(t.isProtected)
      .where(sql`${t.isProtected}`),
    check(
      "role_archived_inactive_ck",
      sql`${t.archivedAt} is null or ${t.isActive} = false`,
    ),
    check("role_key_format_ck", sql`${t.key} ~ '^[a-z0-9][a-z0-9_-]*$'`),
    check("role_name_not_blank_ck", sql`length(trim(${t.name})) > 0`),
  ],
);

export const rolePermission = pgTable(
  "role_permission",
  {
    roleId: uuid("role_id")
      .notNull()
      .references(() => role.id, { onDelete: "cascade" }),
    // "<module>.<action>" or "<module>.fields.<group>.<read|edit>".
    // Validated against the code registry; unknown keys grant nothing.
    permissionKey: varchar("permission_key", { length: 150 }).notNull(),
    scope: accessScope("scope"),
    grantedBy: uuid("granted_by").references(() => user.id, {
      onDelete: "set null",
    }),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.roleId, t.permissionKey] }),
    check(
      "role_permission_key_format_ck",
      sql`${t.permissionKey} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$'`,
    ),
  ],
);

export const employee = pgTable(
  "employee",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "restrict" }),
    // NOT NULL + one row per user = exactly one role per employee.
    roleId: uuid("role_id")
      .notNull()
      .references(() => role.id, { onDelete: "restrict" }),
    status: employeeStatus("status").default("active").notNull(),
    // The seeded administrator account. Only it may hold the protected role.
    isProtected: boolean("is_protected").default(false).notNull(),
    // Professional profile (all optional). Name and work email live on the
    // Better Auth `user` row.
    jobTitle: varchar("job_title", { length: 100 }),
    department: varchar("department", { length: 100 }),
    phone: varchar("phone", { length: 40 }),
    employeeCode: varchar("employee_code", { length: 40 }),
    startDate: date("start_date", { mode: "string" }),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    deactivatedBy: uuid("deactivated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Optimistic concurrency for profile edits and status changes.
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
    index("employee_role_idx").on(t.roleId),
    index("employee_status_idx").on(t.status),
    uniqueIndex("employee_code_lower_uq")
      .on(sql`lower(${t.employeeCode})`)
      .where(sql`${t.employeeCode} is not null`),
    check(
      "employee_job_title_not_blank_ck",
      sql`${t.jobTitle} is null or length(trim(${t.jobTitle})) > 0`,
    ),
    check(
      "employee_department_not_blank_ck",
      sql`${t.department} is null or length(trim(${t.department})) > 0`,
    ),
    check(
      "employee_code_format_ck",
      sql`${t.employeeCode} is null or ${t.employeeCode} ~ '^[A-Za-z0-9][A-Za-z0-9._/-]*$'`,
    ),
    check(
      "employee_phone_format_ck",
      sql`${t.phone} is null or ${t.phone} ~ '^\\+?[0-9][0-9 ().-]{4,38}$'`,
    ),
    check(
      "employee_deactivated_ck",
      sql`(${t.status} = 'inactive') = (${t.deactivatedAt} is not null)`,
    ),
    check("employee_version_ck", sql`${t.version} >= 1`),
    uniqueIndex("employee_single_protected_uq")
      .on(t.isProtected)
      .where(sql`${t.isProtected}`),
    check(
      "employee_protected_active_ck",
      sql`not ${t.isProtected} or ${t.status} = 'active'`,
    ),
  ],
);

export const moduleSetting = pgTable("module_setting", {
  moduleKey: varchar("module_key", { length: 64 }).primaryKey(),
  enabled: boolean("enabled").notNull(),
  updatedBy: uuid("updated_by").references(() => user.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
