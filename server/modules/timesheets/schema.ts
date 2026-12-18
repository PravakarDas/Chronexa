// Timesheets (Day 7): manual time entries, their work sessions, planned
// hours (proposed, approved, estimated) and the per-project billing default.
// Plan: docs/plans/timesheets.md. Rules: docs/BUSINESS_RULES.md
// ("Timesheets").
//
// Storage rules (all durations are whole minutes, never floats):
// - time_entry.duration_minutes is the actual time: the entered duration
//   (mode "duration"), or the sum of the current sessions (mode "sessions"),
//   or the override when one is recorded (sessions mode only, with a reason).
// - billable + non-billable = actual: billable_minutes is stored,
//   non_billable_minutes is generated (duration − billable).
// - An entry's employee and project never change; its task may change
//   within the same project (composite foreign key). Moving to another
//   project voids the entry and links it to its replacement.
// - Nothing is deleted: entries are voided (final), sessions are superseded,
//   planned values are cleared to null (unset, never zero).
// - Planned minutes are nullable: null = not set, 0 = an explicit zero.
//
// Database guards (migration 0013, custom SQL; docs/DATABASE.md
// "Timesheets (migration 0013)") enforce the identity, lifecycle,
// eligibility, version, session and isolation rules again for every caller.
//
// No "server-only" import here: drizzle-kit and CLI scripts load this file.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "../../../db/schema";
import { employee } from "../access/schema";
import { project } from "../projects/schema";
import { task } from "../tasks/schema";

/** How the actual duration of an entry was entered. */
export const timeEntryMode = pgEnum("time_entry_mode", [
  "duration",
  "sessions",
]);
export type TimeEntryMode = (typeof timeEntryMode.enumValues)[number];

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

// ---------------------------------------------------------------- entries

export const timeEntry = pgTable(
  "time_entry",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Whose time this is. Never changes.
    userId: uuid("user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    // Never changes (guard trigger); a move creates a replacement entry.
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    // Optional task or subtask of the same project (time_entry_task_fk).
    taskId: uuid("task_id"),
    // The company-timezone date the work belongs to (sessions start on it).
    workDate: date("work_date", { mode: "string" }).notNull(),
    mode: timeEntryMode("mode").notNull(),
    // Mode "duration": the duration typed directly.
    enteredMinutes: integer("entered_minutes"),
    // Mode "sessions": the sum of the current (not superseded) sessions,
    // checked at commit by the database.
    sessionsMinutes: integer("sessions_minutes"),
    // Mode "sessions" only: replaces the session sum; the sessions are kept.
    overrideMinutes: integer("override_minutes"),
    // Required with an override. Internal; never written to the audit log.
    overrideReason: varchar("override_reason", { length: 500 }),
    // Actual minutes: override, else entered, else the session sum.
    durationMinutes: integer("duration_minutes").notNull(),
    billableMinutes: integer("billable_minutes").notNull(),
    nonBillableMinutes: integer("non_billable_minutes").generatedAlwaysAs(
      sql`duration_minutes - billable_minutes`,
    ),
    // Internal work note. Never in the audit log or the future portal.
    description: text("description"),
    // Idempotency: one entry per creator and request id. request_hash is
    // the SHA-256 of the normalised request, so a reused id with different
    // input is refused.
    clientRequestId: uuid("client_request_id").notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: uuid("voided_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Internal; never written to the audit log.
    voidReason: varchar("void_reason", { length: 500 }),
    // Set when the entry was voided by a move to another project.
    replacedByEntryId: uuid("replaced_by_entry_id"),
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
      name: "time_entry_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "time_entry_replaced_by_fk",
      columns: [t.replacedByEntryId],
      foreignColumns: [t.id],
    }).onDelete("restrict"),
    // Target of the session foreign key (session employee = entry employee).
    unique("time_entry_id_user_uq").on(t.id, t.userId),
    uniqueIndex("time_entry_request_uq").on(t.createdBy, t.clientRequestId),
    uniqueIndex("time_entry_replaced_by_uq")
      .on(t.replacedByEntryId)
      .where(sql`${t.replacedByEntryId} is not null`),
    index("time_entry_user_date_idx").on(t.userId, t.workDate),
    index("time_entry_project_date_idx").on(t.projectId, t.workDate),
    index("time_entry_project_task_idx").on(t.projectId, t.taskId),
    index("time_entry_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} is not null`),
    index("time_entry_work_date_idx").on(t.workDate),
    check(
      "time_entry_duration_range_ck",
      sql`${t.durationMinutes} between 1 and 1440`,
    ),
    check(
      "time_entry_entered_range_ck",
      sql`${t.enteredMinutes} is null or ${t.enteredMinutes} between 1 and 1440`,
    ),
    check(
      "time_entry_sessions_range_ck",
      sql`${t.sessionsMinutes} is null or ${t.sessionsMinutes} between 1 and 1440`,
    ),
    check(
      "time_entry_override_range_ck",
      sql`${t.overrideMinutes} is null or ${t.overrideMinutes} between 1 and 1440`,
    ),
    // Mode consistency: duration mode has only the entered value; sessions
    // mode has the session sum and, optionally, an override with a reason.
    check(
      "time_entry_mode_ck",
      sql`(${t.mode} = 'duration' and ${t.enteredMinutes} is not null and ${t.sessionsMinutes} is null
            and ${t.overrideMinutes} is null and ${t.overrideReason} is null)
       or (${t.mode} = 'sessions' and ${t.enteredMinutes} is null and ${t.sessionsMinutes} is not null
            and (${t.overrideMinutes} is null) = (${t.overrideReason} is null))`,
    ),
    check(
      "time_entry_duration_ck",
      sql`${t.durationMinutes} = coalesce(${t.overrideMinutes}, ${t.enteredMinutes}, ${t.sessionsMinutes})`,
    ),
    check(
      "time_entry_billable_ck",
      sql`${t.billableMinutes} between 0 and ${t.durationMinutes}`,
    ),
    check(
      "time_entry_override_reason_ck",
      sql`${t.overrideReason} is null or length(trim(${t.overrideReason})) > 0`,
    ),
    check(
      "time_entry_description_ck",
      sql`${t.description} is null or (length(${t.description}) <= 2000 and length(trim(${t.description})) > 0)`,
    ),
    check(
      "time_entry_request_hash_ck",
      sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "time_entry_void_ck",
      sql`(${t.voidedAt} is null) = (${t.voidReason} is null)
        and (${t.voidReason} is null or length(trim(${t.voidReason})) > 0)
        and (${t.replacedByEntryId} is null or ${t.voidedAt} is not null)`,
    ),
    check(
      "time_entry_replaced_not_self_ck",
      sql`${t.replacedByEntryId} is null or ${t.replacedByEntryId} <> ${t.id}`,
    ),
    check("time_entry_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- sessions

/**
 * Work sessions of a sessions-mode entry. Sessions are never changed or
 * deleted: replacing them marks the current rows superseded (once) and adds
 * new rows, so the original start and end times stay in the database.
 * Every session starts on the entry's work date (company timezone) and
 * lasts 1 minute to 24 hours, in whole minutes. Current sessions of one
 * entry never overlap (guard trigger).
 */
export const timeEntrySession = pgTable(
  "time_entry_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    timeEntryId: uuid("time_entry_id").notNull(),
    // Copy of the entry's employee (composite foreign key), for overlap
    // warnings across that employee's entries.
    userId: uuid("user_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    minutes: integer("minutes").generatedAlwaysAs(
      sql`(extract(epoch from (ended_at - started_at)) / 60)::integer`,
    ),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededBy: uuid("superseded_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: "time_entry_session_entry_fk",
      columns: [t.timeEntryId, t.userId],
      foreignColumns: [timeEntry.id, timeEntry.userId],
    }).onDelete("restrict"),
    index("time_entry_session_entry_current_idx")
      .on(t.timeEntryId)
      .where(sql`${t.supersededAt} is null`),
    index("time_entry_session_user_current_idx")
      .on(t.userId, t.startedAt)
      .where(sql`${t.supersededAt} is null`),
    check(
      "time_entry_session_order_ck",
      sql`${t.endedAt} > ${t.startedAt} and ${t.endedAt} - ${t.startedAt} <= interval '24 hours'`,
    ),
    check(
      "time_entry_session_whole_minutes_ck",
      sql`extract(epoch from ${t.startedAt}) % 60 = 0 and extract(epoch from ${t.endedAt}) % 60 = 0`,
    ),
    check(
      "time_entry_session_superseded_ck",
      sql`${t.supersededAt} is null or ${t.supersededAt} >= ${t.createdAt}`,
    ),
  ],
);

// ---------------------------------------------------------------- planned

/**
 * Planned hours of a project (task_id null) or of one task or subtask of it.
 * Each value is null (not set) or an explicit number of minutes (0 allowed).
 * Roll-ups are calculated when read (docs/BUSINESS_RULES.md "Timesheets":
 * an explicit value higher in the hierarchy wins). Never deleted: clearing
 * a value sets it to null.
 */
export const timeBudget = pgTable(
  "time_budget",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    taskId: uuid("task_id"),
    // Field group timesheets.client_hours.
    proposedMinutes: integer("proposed_minutes"),
    approvedMinutes: integer("approved_minutes"),
    // Field group timesheets.estimates.
    estimatedMinutes: integer("estimated_minutes"),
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
      name: "time_budget_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    uniqueIndex("time_budget_project_uq")
      .on(t.projectId)
      .where(sql`${t.taskId} is null`),
    uniqueIndex("time_budget_task_uq")
      .on(t.taskId)
      .where(sql`${t.taskId} is not null`),
    check(
      "time_budget_values_ck",
      sql`(${t.proposedMinutes} is null or ${t.proposedMinutes} between 0 and 6000000)
      and (${t.approvedMinutes} is null or ${t.approvedMinutes} between 0 and 6000000)
      and (${t.estimatedMinutes} is null or ${t.estimatedMinutes} between 0 and 6000000)`,
    ),
    check("time_budget_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- settings

/**
 * Timesheets settings of one project. billable_by_default decides the
 * billing split of new entries created by people without billing Edit
 * (all billable or all non-billable). Kept here, not derived from the
 * project's pricing model, which is a restricted financial field. No row
 * means the default: billable.
 */
export const projectTimeSetting = pgTable(
  "project_time_setting",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => project.id, { onDelete: "restrict" }),
    // Field group timesheets.billing.
    billableByDefault: boolean("billable_by_default").default(true).notNull(),
    version: integer("version").default(1).notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    ...timestamps,
  },
  (t) => [check("project_time_setting_version_ck", sql`${t.version} >= 1`)],
);
