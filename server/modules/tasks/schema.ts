// Tasks and milestones: configurable task statuses, milestones, tasks with
// subtasks, task assignments (periods), finish-to-start dependencies and the
// append-only task status history. Every task and milestone belongs to one
// project for ever; its client is always the project's client.
//
// Database rules (migration 0009, docs/DATABASE.md, docs/plans/
// task-milestone-management.md):
// - `task.code` comes from `task_code_seq` through chronexa_next_task_code()
//   (TSK-00001 … TSK-99999, TSK-100000 …), is unique and never changes.
// - Composite foreign keys keep a task's parent, milestone, assignments and
//   dependencies inside the task's own project: (project_id, x) → (project_id,
//   id). A row of another project can never be referenced.
// - A task's status category is copied from its status through the composite
//   foreign key (status_id, status_category) → task_status (id, category).
// - Eligibility (one rule): an employee is eligible in a project when they are
//   active and are the project owner or a current project team member. Task
//   owners and assignees of open tasks of non-archived projects are always
//   eligible (immediate checks plus a deferred check at commit).
// - Tasks, milestones, assignments and dependencies of an archived client or
//   project are read-only, and so are those of a completed or cancelled
//   project (one exception: ending the task assignment of an employee who is
//   no longer eligible). Nothing is deleted except dependency rows (an
//   association).
// - task_status_change is append-only and written only by a SECURITY DEFINER
//   trigger, with the due date at each change.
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
  pgSequence,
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
import {
  project,
  projectPriority,
  projectStatusCategory,
  recordVisibility,
} from "../projects/schema";

// ---------------------------------------------------------------- enums

/** Milestone lifecycle (fixed; milestones have no configurable statuses). */
export const milestoneStatus = pgEnum("milestone_status", [
  "open",
  "completed",
  "cancelled",
]);
export type MilestoneStatus = (typeof milestoneStatus.enumValues)[number];

// Task statuses reuse the project status categories (open, on_hold,
// completed, cancelled): business behaviour depends only on the category.
export type TaskStatusCategory =
  (typeof projectStatusCategory.enumValues)[number];

// Owned by task.code (migration 0009), so test resets restart it. Gaps are
// normal (rolled-back inserts); numbers are never reused.
export const taskCodeSeq = pgSequence("task_code_seq", {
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

// ---------------------------------------------------------------- statuses

/**
 * Administered task statuses (same rules as project statuses): exactly one
 * active default in the open category, every category keeps an active
 * status, categories never change, statuses are never deleted.
 */
export const taskStatus = pgTable(
  "task_status",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    label: varchar("label", { length: 60 }).notNull(),
    // Never changes after creation (guard trigger).
    category: projectStatusCategory("category").notNull(),
    color: varchar("color", { length: 20 }).default("gray").notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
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
    // Target of task (status_id, status_category).
    unique("task_status_id_category_uq").on(t.id, t.category),
    uniqueIndex("task_status_label_lower_uq").on(sql`lower(${t.label})`),
    uniqueIndex("task_status_default_uq")
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
    index("task_status_sort_idx").on(t.sortOrder),
    check("task_status_label_not_blank_ck", sql`length(trim(${t.label})) > 0`),
    check(
      "task_status_color_ck",
      sql`${t.color} in ('gray', 'blue', 'teal', 'green', 'amber', 'orange', 'red', 'purple')`,
    ),
    check(
      "task_status_sort_order_ck",
      sql`${t.sortOrder} between -100000 and 100000`,
    ),
    check(
      "task_status_default_active_ck",
      sql`not ${t.isDefault} or (${t.isActive} and ${t.category} = 'open')`,
    ),
    check("task_status_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- milestones

export const milestone = pgTable(
  "milestone",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Never changes (guard trigger).
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    name: varchar("name", { length: 200 }).notNull(),
    // Markdown (rendered without raw HTML). Never written to the audit log.
    description: text("description"),
    dueDate: date("due_date", { mode: "string" }),
    status: milestoneStatus("status").default("open").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: uuid("completed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => user.id, {
      onDelete: "set null",
    }),
    visibility: recordVisibility("visibility").default("internal").notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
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
    // Target of task (project_id, milestone_id).
    unique("milestone_project_id_uq").on(t.projectId, t.id),
    index("milestone_project_sort_idx").on(t.projectId, t.sortOrder),
    index("milestone_open_due_idx")
      .on(t.dueDate)
      .where(sql`${t.status} = 'open'`),
    check("milestone_name_not_blank_ck", sql`length(trim(${t.name})) > 0`),
    check(
      "milestone_description_length_ck",
      sql`${t.description} is null or length(${t.description}) <= 10000`,
    ),
    check(
      "milestone_completed_ck",
      sql`(${t.status} = 'completed') = (${t.completedAt} is not null)`,
    ),
    check(
      "milestone_cancelled_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
    ),
    check(
      "milestone_sort_order_ck",
      sql`${t.sortOrder} between -100000 and 100000`,
    ),
    check("milestone_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- tasks

export const task = pgTable(
  "task",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Generated by the database; never supplied or changed by the app.
    code: varchar("code", { length: 20 })
      .notNull()
      .unique()
      .default(sql`chronexa_next_task_code()`),
    // Never changes (guard trigger).
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    // Same project (composite foreign key task_parent_fk). At most 10 levels.
    parentTaskId: uuid("parent_task_id"),
    // Same project (composite foreign key task_milestone_fk).
    milestoneId: uuid("milestone_id"),
    name: varchar("name", { length: 200 }).notNull(),
    // Markdown (rendered without raw HTML). Never written to the audit log.
    description: text("description"),
    // Markdown for the client; shown in the portal while the task is visible.
    clientNotes: text("client_notes"),
    statusId: uuid("status_id").notNull(),
    // Copy of the status category, kept right by the composite foreign key.
    statusCategory: projectStatusCategory("status_category").notNull(),
    priority: projectPriority("priority").default("medium").notNull(),
    // Accountable employee; defines the "own" record scope. Always eligible
    // while the task is open (see the header).
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => employee.userId, { onDelete: "restrict" }),
    startDate: date("start_date", { mode: "string" }),
    dueDate: date("due_date", { mode: "string" }),
    // Set exactly while the status category is `completed`.
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: uuid("completed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Set exactly while the status category is `cancelled`.
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references(() => user.id, {
      onDelete: "set null",
    }),
    visibility: recordVisibility("visibility").default("internal").notNull(),
    // Order among siblings.
    sortOrder: integer("sort_order").default(0).notNull(),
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
    // Target of the composite foreign keys below and on child tables.
    unique("task_project_id_uq").on(t.projectId, t.id),
    foreignKey({
      name: "task_status_fk",
      columns: [t.statusId, t.statusCategory],
      foreignColumns: [taskStatus.id, taskStatus.category],
    }).onDelete("restrict"),
    foreignKey({
      name: "task_parent_fk",
      columns: [t.projectId, t.parentTaskId],
      foreignColumns: [t.projectId, t.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "task_milestone_fk",
      columns: [t.projectId, t.milestoneId],
      foreignColumns: [milestone.projectId, milestone.id],
    }).onDelete("restrict"),
    index("task_project_parent_idx").on(t.projectId, t.parentTaskId),
    index("task_project_category_idx").on(t.projectId, t.statusCategory),
    index("task_parent_idx").on(t.parentTaskId),
    index("task_milestone_idx").on(t.milestoneId),
    index("task_owner_idx").on(t.ownerUserId),
    index("task_status_idx").on(t.statusId),
    index("task_project_name_lower_idx").on(t.projectId, sql`lower(${t.name})`),
    index("task_created_idx").on(t.createdAt),
    // Overdue and due-soon lists.
    index("task_open_due_idx")
      .on(t.dueDate)
      .where(sql`${t.statusCategory} in ('open', 'on_hold')`),
    check("task_code_format_ck", sql`${t.code} ~ '^TSK-[0-9]{5,}$'`),
    check("task_name_not_blank_ck", sql`length(trim(${t.name})) > 0`),
    check(
      "task_parent_not_self_ck",
      sql`${t.parentTaskId} is null or ${t.parentTaskId} <> ${t.id}`,
    ),
    check(
      "task_dates_ck",
      sql`${t.dueDate} is null or ${t.startDate} is null or ${t.dueDate} >= ${t.startDate}`,
    ),
    check(
      "task_completed_ck",
      sql`(${t.statusCategory} = 'completed') = (${t.completedAt} is not null)`,
    ),
    check(
      "task_cancelled_ck",
      sql`(${t.statusCategory} = 'cancelled') = (${t.cancelledAt} is not null)`,
    ),
    check(
      "task_description_length_ck",
      sql`${t.description} is null or length(${t.description}) <= 20000`,
    ),
    check(
      "task_client_notes_length_ck",
      sql`${t.clientNotes} is null or length(${t.clientNotes}) <= 10000`,
    ),
    check("task_sort_order_ck", sql`${t.sortOrder} between -100000 and 100000`),
    check("task_version_ck", sql`${t.version} >= 1`),
  ],
);

// ---------------------------------------------------------------- assignments

/**
 * One row per assignment period. Removing sets removed_at/removed_by once;
 * re-adding the employee creates a new row. Never deleted. project_id is a
 * copy of the task's project (composite foreign key), so eligibility and the
 * read-only rules are checked without joining through the task.
 */
export const taskAssignment = pgTable(
  "task_assignment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id").notNull(),
    projectId: uuid("project_id").notNull(),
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
    foreignKey({
      name: "task_assignment_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    uniqueIndex("task_assignment_current_uq")
      .on(t.taskId, t.userId)
      .where(sql`${t.removedAt} is null`),
    // Record scope ("assigned") and "my tasks".
    index("task_assignment_user_current_idx")
      .on(t.userId, t.taskId)
      .where(sql`${t.removedAt} is null`),
    // Eligibility checks per project and employee.
    index("task_assignment_project_user_current_idx")
      .on(t.projectId, t.userId)
      .where(sql`${t.removedAt} is null`),
    index("task_assignment_task_idx").on(t.taskId),
    check(
      "task_assignment_removed_ck",
      sql`${t.removedAt} is null or ${t.removedAt} >= ${t.assignedAt}`,
    ),
  ],
);

// ---------------------------------------------------------------- dependencies

/**
 * Finish-to-start: the successor cannot be completed while the predecessor
 * is open. Both tasks are in the same project (composite foreign keys). No
 * cycles, never between a task and its ancestor or descendant, at most 50
 * predecessors per task (trigger). Removing a dependency deletes the row (an
 * association; the change is audited by the service).
 */
export const taskDependency = pgTable(
  "task_dependency",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    predecessorTaskId: uuid("predecessor_task_id").notNull(),
    successorTaskId: uuid("successor_task_id").notNull(),
    createdBy: uuid("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: "task_dependency_predecessor_fk",
      columns: [t.projectId, t.predecessorTaskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "task_dependency_successor_fk",
      columns: [t.projectId, t.successorTaskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    unique("task_dependency_pair_uq").on(
      t.predecessorTaskId,
      t.successorTaskId,
    ),
    index("task_dependency_successor_idx").on(t.successorTaskId),
    check(
      "task_dependency_not_self_ck",
      sql`${t.predecessorTaskId} <> ${t.successorTaskId}`,
    ),
  ],
);

// ---------------------------------------------------------------- history

/**
 * Append-only task status history, written by the database on creation and
 * on every status change. Categories and the due date are snapshots, so
 * later configuration or date changes never alter what history means
 * (missed deadlines, rework = reopenings).
 */
export const taskStatusChange = pgTable(
  "task_status_change",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => task.id, { onDelete: "restrict" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "restrict" }),
    fromStatusId: uuid("from_status_id").references(() => taskStatus.id, {
      onDelete: "restrict",
    }),
    fromCategory: projectStatusCategory("from_category"),
    toStatusId: uuid("to_status_id")
      .notNull()
      .references(() => taskStatus.id, { onDelete: "restrict" }),
    toCategory: projectStatusCategory("to_category").notNull(),
    // The task's due date when the change happened.
    dueDate: date("due_date", { mode: "string" }),
    changedBy: uuid("changed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("task_status_change_task_idx").on(t.taskId, t.changedAt),
    index("task_status_change_project_idx").on(t.projectId, t.changedAt),
    check(
      "task_status_change_from_ck",
      sql`(${t.fromStatusId} is null) = (${t.fromCategory} is null)`,
    ),
  ],
);

// ---------------------------------------------------------------- comments

/**
 * Internal task comments (T13, migration 0011). Markdown, internal only (the
 * client portal never shows them). The author may edit the text within 15
 * minutes of posting; a comment is removed by recording removed_at/by once
 * (never deleted; the text stays stored but is never shown again). Comments
 * of a completed, cancelled or archived project, or of an archived client,
 * are read-only (guard trigger). Comment text is never written to the audit
 * log.
 */
export const taskComment = pgTable(
  "task_comment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id").notNull(),
    // Copy of the task's project (composite foreign key), never changes.
    projectId: uuid("project_id").notNull(),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    // Always internal (check); kept explicit for the Day 11 portal.
    visibility: recordVisibility("visibility").default("internal").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedBy: uuid("removed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    version: integer("version").default(1).notNull(),
  },
  (t) => [
    foreignKey({
      name: "task_comment_task_fk",
      columns: [t.projectId, t.taskId],
      foreignColumns: [task.projectId, task.id],
    }).onDelete("restrict"),
    index("task_comment_task_created_idx").on(t.taskId, t.createdAt),
    index("task_comment_project_idx").on(t.projectId),
    check("task_comment_body_not_blank_ck", sql`length(trim(${t.body})) > 0`),
    check("task_comment_body_length_ck", sql`length(${t.body}) <= 5000`),
    check("task_comment_internal_ck", sql`${t.visibility} = 'internal'`),
    check(
      "task_comment_edited_ck",
      sql`${t.editedAt} is null or ${t.editedAt} >= ${t.createdAt}`,
    ),
    check(
      "task_comment_removed_ck",
      sql`${t.removedAt} is null or ${t.removedAt} >= ${t.createdAt}`,
    ),
    check("task_comment_version_ck", sql`${t.version} >= 1`),
  ],
);
