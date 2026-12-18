// Task reports (T12): the project overview's task and milestone progress,
// and the dashboard's "my tasks" summary and workload.
//
// Rules (D10, C4, BUSINESS_RULES):
// - progress is computed on read from leaf tasks only (no double counting
//   of a parent and its subtasks); cancelled tasks are excluded from the
//   totals and reported separately;
// - "today" is the company date (COMPANY_TIMEZONE, default Asia/Dhaka);
//   overdue = due before today, the task open or on hold, its project open
//   or on hold and not archived; due soon = due today .. today + 7 days;
// - every count is inside the viewer's tasks.view scope (project scope
//   included): tasks the viewer cannot see are never counted, and no
//   "hidden" totals are returned;
// - workload names only employees (display names, never e-mail addresses)
//   among tasks the viewer can see.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { addDays, companyDate } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { project } from "../projects/schema";
import { DUE_SOON_DAYS, OPEN_TASK_CATEGORIES } from "./constants";
import { type Progress, progressOf } from "./progress";
import { findVisibleProject, leafCounts } from "./repository";
import { milestone, task, taskAssignment, taskStatus } from "./schema";
import { projectIdSchema } from "./validation";

export interface ReportOptions {
  /** The moment "today" is taken from (tests); default now. */
  now?: Date;
}

const openTask = () => inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]);
const liveProject = () =>
  and(
    inArray(project.statusCategory, [...OPEN_TASK_CATEGORIES]),
    isNull(project.archivedAt),
  );
const overdueCond = (today: string) =>
  and(openTask(), liveProject(), lt(task.dueDate, today));
const mineCond = (userId: string) =>
  or(
    eq(task.ownerUserId, userId),
    sql`exists (select 1 from ${taskAssignment} where ${taskAssignment.taskId} = ${task.id} and ${taskAssignment.userId} = ${userId} and ${taskAssignment.removedAt} is null)`,
  );

const n = (v: unknown) => Number(v ?? 0);

// ---------------------------------------------------------------- project

export interface ProjectTaskOverview {
  /** Leaf-task progress of the tasks the viewer can see. */
  progress: Progress;
  openTasks: number;
  overdueTasks: number;
  milestones: {
    open: number;
    completed: number;
    cancelled: number;
    /** Open milestones due before today. */
    overdue: number;
  };
}

/**
 * Task and milestone progress for the project overview. The project must
 * be visible (missing and invisible: not found).
 */
export async function projectTaskOverview(
  actor: Actor,
  projectId: string,
  opts: ReportOptions = {},
  registry: Registry = appRegistry,
): Promise<ProjectTaskOverview> {
  const grant = authorize(actor, "tasks.view", registry);
  const id = parseInput(projectIdSchema, projectId);
  const p = await findVisibleProject(db, actor, id, registry);
  if (!p) throw notFound("Project not found.");
  const today = companyDate(opts.now ?? new Date());
  const scope = scopeWhere(actor, grant, registry);
  const inProject = and(eq(task.projectId, id), scope);

  const leaves = (await leafCounts(db, task.projectId, inProject)).get(id) ?? {
    leaves: 0,
    completed: 0,
    cancelled: 0,
  };
  const [t] = await db
    .select({
      open: sql<number>`count(*) filter (where ${openTask()})::int`,
      overdue: sql<number>`count(*) filter (where ${overdueCond(today)})::int`,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(inProject);
  const live =
    p.archivedAt === null &&
    (p.statusCategory === "open" || p.statusCategory === "on_hold");
  const [m] = await db
    .select({
      open: sql<number>`count(*) filter (where ${milestone.status} = 'open')::int`,
      completed: sql<number>`count(*) filter (where ${milestone.status} = 'completed')::int`,
      cancelled: sql<number>`count(*) filter (where ${milestone.status} = 'cancelled')::int`,
      overdue: sql<number>`count(*) filter (where ${milestone.status} = 'open' and ${milestone.dueDate} < ${today})::int`,
    })
    .from(milestone)
    .where(eq(milestone.projectId, id));
  return {
    progress: progressOf(leaves),
    openTasks: n(t?.open),
    overdueTasks: n(t?.overdue),
    milestones: {
      open: n(m?.open),
      completed: n(m?.completed),
      cancelled: n(m?.cancelled),
      overdue: live ? n(m?.overdue) : 0,
    },
  };
}

// ---------------------------------------------------------------- dashboard

export interface DashboardTask {
  id: string;
  code: string;
  name: string;
  projectCode: string;
  projectName: string;
  statusLabel: string;
  statusColor: string;
  dueDate: string | null;
  overdue: boolean;
}

export interface MyTaskSummary {
  today: string;
  /** Open or on-hold tasks I own or am assigned to (live projects). */
  open: number;
  overdue: number;
  dueSoon: number;
  /** The next tasks to look at: overdue first, then by due date (max 8). */
  next: DashboardTask[];
}

export async function myTaskSummary(
  actor: Actor,
  opts: ReportOptions = {},
  registry: Registry = appRegistry,
): Promise<MyTaskSummary> {
  const grant = authorize(actor, "tasks.view", registry);
  const today = companyDate(opts.now ?? new Date());
  const where = and(
    scopeWhere(actor, grant, registry),
    mineCond(actor.userId),
    openTask(),
    liveProject(),
  );
  const [c] = await db
    .select({
      open: count(),
      overdue: sql<number>`count(*) filter (where ${lt(task.dueDate, today)})::int`,
      dueSoon: sql<number>`count(*) filter (where ${task.dueDate} between ${today} and ${addDays(today, DUE_SOON_DAYS)})::int`,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(where);
  const next = await db
    .select({
      id: task.id,
      code: task.code,
      name: task.name,
      projectCode: project.code,
      projectName: project.name,
      statusLabel: taskStatus.label,
      statusColor: taskStatus.color,
      dueDate: task.dueDate,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .where(where)
    .orderBy(sql`${task.dueDate} asc nulls last`, desc(task.updatedAt))
    .limit(8);
  return {
    today,
    open: n(c?.open),
    overdue: n(c?.overdue),
    dueSoon: n(c?.dueSoon),
    next: next.map((r) => ({
      ...r,
      overdue: r.dueDate !== null && r.dueDate < today,
    })),
  };
}

export interface WorkloadRow {
  userId: string;
  name: string;
  open: number;
  overdue: number;
}

/**
 * Open and overdue tasks per current assignee, among the tasks the viewer
 * can see (live projects only). At most 50 employees, busiest first.
 */
export async function taskWorkload(
  actor: Actor,
  opts: ReportOptions = {},
  registry: Registry = appRegistry,
): Promise<WorkloadRow[]> {
  const grant = authorize(actor, "tasks.view", registry);
  const today = companyDate(opts.now ?? new Date());
  const where: SQL | undefined = and(
    scopeWhere(actor, grant, registry),
    openTask(),
    liveProject(),
    isNull(taskAssignment.removedAt),
  );
  const rows = await db
    .select({
      userId: taskAssignment.userId,
      name: user.name,
      open: count(),
      overdue: sql<number>`count(*) filter (where ${lt(task.dueDate, today)})::int`,
    })
    .from(taskAssignment)
    .innerJoin(task, eq(task.id, taskAssignment.taskId))
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(user, eq(user.id, taskAssignment.userId))
    .where(where)
    .groupBy(taskAssignment.userId, user.name)
    .orderBy(desc(count()), asc(user.name))
    .limit(50);
  return rows.map((r) => ({
    userId: r.userId,
    name: r.name,
    open: n(r.open),
    overdue: n(r.overdue),
  }));
}
