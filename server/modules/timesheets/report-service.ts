// Time reports and summaries (TS5 backend for TS6/TS7): my daily and weekly
// time, employee and team summaries, project and task summaries with
// roll-ups and planned hours, the dashboard figures and the read interface
// for the future Finance module. No exports (CSV/Excel/PDF are Reporting).
//
// Every figure is calculated on read from exact stored minutes and counts
// only entries inside the viewer's timesheets.view scope; voided entries
// are never counted. Billable and non-billable figures appear only with
// billing Read; planned values only with the Read of their field group.
// A figure that may not cover every entry of a project is marked
// `complete: false` (partial) and is never presented as the project total.
// Names and ids of projects, tasks and clients the viewer cannot see are
// never returned: such time is grouped as "restricted".
import "server-only";
import {
  type SQL,
  and,
  asc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { user } from "@/db/schema";
import {
  addDays,
  companyToday,
  daysBetween,
  weekDates,
  weekStartOf,
} from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import { forbidden, notFound, validation } from "@/server/core/authz/errors";
import { canField } from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { task } from "../tasks/schema";
import { readablePlannedFields } from "./budget-service";
import { FINANCE_PAGE_SIZE, MAX_REPORT_RANGE_DAYS } from "./constants";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  TASK_NOT_FOUND,
  coversWholeProject,
  findVisibleProject,
  viewScopes,
  visibleProjects,
  visibleTasks,
} from "./repository";
import {
  type ActualTotals,
  type PlannedResult,
  type ProjectPlanned,
  type TreeNode,
  ZERO,
  addTotals,
  projectPlanned,
  rollUpActual,
  rollUpPlanned,
  variance,
} from "./rollup";
import { timeBudget, timeEntry } from "./schema";
import { projectVisibleCondition, taskVisibleCondition } from "./scope-sql";
import {
  dateRangeSchema,
  employeeSummarySchema,
  financeQuantitiesSchema,
  projectSummarySchema,
  taskSummarySchema,
  weekSchema,
} from "./validation";
import { PLANNED_FIELDS, type PlannedField } from "./validation";

// ---------------------------------------------------------------- shared

/** Totals as shown to a viewer: billing figures only with billing Read. */
export interface TimeTotals {
  durationMinutes: number;
  billableMinutes?: number;
  nonBillableMinutes?: number;
}

function shown(t: ActualTotals, billingRead: boolean): TimeTotals {
  return billingRead
    ? {
        durationMinutes: t.durationMinutes,
        billableMinutes: t.billableMinutes,
        nonBillableMinutes: t.durationMinutes - t.billableMinutes,
      }
    : { durationMinutes: t.durationMinutes };
}

/**
 * Whether the viewer sees every project (projects.view without limit). At
 * timesheets.view All, entries are still limited to visible projects, so a
 * cross-project total is complete only then.
 */
function seesAllProjects(actor: Actor, registry: Registry): boolean {
  const { projects } = viewScopes(actor, registry);
  return projectVisibleCondition(actor.userId, projects) === undefined;
}

function assertRange(from: string, to: string) {
  if (daysBetween(from, to) + 1 > MAX_REPORT_RANGE_DAYS) {
    throw validation(
      `Choose a range of at most ${MAX_REPORT_RANGE_DAYS} days.`,
      { field: "to" },
    );
  }
}

const sums = {
  duration: sql<number>`coalesce(sum(${timeEntry.durationMinutes}), 0)::int`,
  billable: sql<number>`coalesce(sum(${timeEntry.billableMinutes}), 0)::int`,
};

function totalsOf(
  r: { duration: number; billable: number } | undefined,
): ActualTotals {
  return r
    ? {
        durationMinutes: Number(r.duration),
        billableMinutes: Number(r.billable),
      }
    : ZERO;
}

/** Visible, not voided entries (the viewer's scope) plus extra conditions. */
function entryWhere(
  actor: Actor,
  registry: Registry,
  ...extra: (SQL | undefined)[]
) {
  const grant = authorize(actor, "timesheets.view", registry);
  return and(
    scopeWhere(actor, grant, registry),
    isNull(timeEntry.voidedAt),
    ...extra,
  );
}

function inRange(from: string | null, to: string | null) {
  return and(
    from ? gte(timeEntry.workDate, from) : undefined,
    to ? lte(timeEntry.workDate, to) : undefined,
  );
}

// ---------------------------------------------------------------- my time

export interface DayTotals extends TimeTotals {
  date: string;
}

/**
 * The actor's own time per day (every own entry, including entries of
 * projects they can no longer see). Needs timesheets.view.
 */
export async function myDailyTime(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ days: DayTotals[]; total: TimeTotals }> {
  authorize(actor, "timesheets.view", registry);
  const { from, to } = parseInput(dateRangeSchema, input);
  assertRange(from, to);
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const rows = await db
    .select({ date: timeEntry.workDate, ...sums })
    .from(timeEntry)
    .where(
      entryWhere(
        actor,
        registry,
        eq(timeEntry.userId, actor.userId),
        inRange(from, to),
      ),
    )
    .groupBy(timeEntry.workDate);
  const byDate = new Map(rows.map((r) => [r.date, totalsOf(r)]));
  const days: DayTotals[] = [];
  let total = ZERO;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const t = byDate.get(d) ?? ZERO;
    total = {
      durationMinutes: total.durationMinutes + t.durationMinutes,
      billableMinutes: total.billableMinutes + t.billableMinutes,
    };
    days.push({ date: d, ...shown(t, billingRead) });
  }
  return { days, total: shown(total, billingRead) };
}

export interface ProjectBucket extends TimeTotals {
  /** null for the "restricted" bucket (projects the viewer cannot see). */
  project: { id: string; code: string; name: string } | null;
}

/** Totals per project; hidden projects are one restricted bucket. */
async function byProject(
  actor: Actor,
  where: SQL | undefined,
  billingRead: boolean,
  registry: Registry,
): Promise<ProjectBucket[]> {
  const rows = await db
    .select({ projectId: timeEntry.projectId, ...sums })
    .from(timeEntry)
    .where(where)
    .groupBy(timeEntry.projectId);
  const projects = await visibleProjects(
    db,
    actor,
    rows.map((r) => r.projectId),
    registry,
  );
  const out: ProjectBucket[] = [];
  const restricted: ActualTotals[] = [];
  for (const r of rows) {
    const p = projects.get(r.projectId);
    const t = totalsOf(r);
    if (p) {
      out.push({
        project: { id: p.id, code: p.code, name: p.name },
        ...shown(t, billingRead),
      });
    } else {
      restricted.push(t);
    }
  }
  out.sort((a, b) =>
    a.project!.name < b.project!.name
      ? -1
      : a.project!.name > b.project!.name
        ? 1
        : 0,
  );
  if (restricted.length > 0)
    out.push({
      project: null,
      ...shown(restricted.reduce(addTotals, ZERO), billingRead),
    });
  return out;
}

/** The actor's own week (Sunday first): per day and per project. */
export async function myWeeklyTime(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  weekStart: string;
  days: DayTotals[];
  projects: ProjectBucket[];
  total: TimeTotals;
}> {
  const { weekOf } = parseInput(weekSchema, input);
  const weekStart = weekStartOf(weekOf ?? companyToday());
  const dates = weekDates(weekStart);
  const daily = await myDailyTime(
    actor,
    { from: dates[0], to: dates[6] },
    registry,
  );
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const projects = await byProject(
    actor,
    entryWhere(
      actor,
      registry,
      eq(timeEntry.userId, actor.userId),
      inRange(dates[0], dates[6]),
    ),
    billingRead,
    registry,
  );
  return { weekStart, days: daily.days, projects, total: daily.total };
}

// ---------------------------------------------------------------- employees

export interface EmployeeTotals extends TimeTotals {
  userId: string;
  name: string;
}

async function byEmployee(
  where: SQL | undefined,
  billingRead: boolean,
): Promise<EmployeeTotals[]> {
  const rows = await db
    .select({ userId: timeEntry.userId, name: user.name, ...sums })
    .from(timeEntry)
    .innerJoin(user, eq(user.id, timeEntry.userId))
    .where(where)
    .groupBy(timeEntry.userId, user.name)
    .orderBy(asc(user.name), asc(timeEntry.userId));
  return rows.map((r) => ({
    userId: r.userId,
    name: r.name,
    ...shown(totalsOf(r), billingRead),
  }));
}

/**
 * Time per employee over a date range (timesheets.view_reports), limited to
 * the viewer's entries scope; optionally one visible project.
 */
export async function employeeTimeSummary(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  employees: EmployeeTotals[];
  total: TimeTotals;
  complete: boolean;
}> {
  authorize(actor, "timesheets.view_reports", registry);
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const f = parseInput(employeeSummarySchema, input);
  assertRange(f.from, f.to);
  let complete = viewGrant.scope === "all" && seesAllProjects(actor, registry);
  let projectCond: SQL | undefined;
  if (f.projectId) {
    const p = await findVisibleProject(db, actor, f.projectId, registry);
    if (!p) throw notFound(PROJECT_NOT_FOUND);
    projectCond = eq(timeEntry.projectId, p.id);
    complete = await coversWholeProject(db, actor, viewGrant, p);
  }
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const where = entryWhere(actor, registry, inRange(f.from, f.to), projectCond);
  const employees = await byEmployee(where, billingRead);
  const total = employees.reduce<ActualTotals>(
    (acc, e) => ({
      durationMinutes: acc.durationMinutes + e.durationMinutes,
      billableMinutes: acc.billableMinutes + (e.billableMinutes ?? 0),
    }),
    ZERO,
  );
  return { employees, total: shown(total, billingRead), complete };
}

export interface TeamRow {
  userId: string;
  name: string;
  days: TimeTotals[];
  total: TimeTotals;
}

/**
 * The week (Sunday first) per employee and day, for the entries the viewer
 * can see (timesheets.view_reports).
 */
export async function teamTimeSummary(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  weekStart: string;
  dates: string[];
  employees: TeamRow[];
  complete: boolean;
}> {
  authorize(actor, "timesheets.view_reports", registry);
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const { weekOf } = parseInput(weekSchema, input);
  const weekStart = weekStartOf(weekOf ?? companyToday());
  const dates = weekDates(weekStart);
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const rows = await db
    .select({
      userId: timeEntry.userId,
      name: user.name,
      date: timeEntry.workDate,
      ...sums,
    })
    .from(timeEntry)
    .innerJoin(user, eq(user.id, timeEntry.userId))
    .where(entryWhere(actor, registry, inRange(dates[0], dates[6])))
    .groupBy(timeEntry.userId, user.name, timeEntry.workDate);
  const people = new Map<
    string,
    { name: string; days: Map<string, ActualTotals> }
  >();
  for (const r of rows) {
    if (!people.has(r.userId))
      people.set(r.userId, { name: r.name, days: new Map() });
    people.get(r.userId)!.days.set(r.date, totalsOf(r));
  }
  const employees = [...people.entries()]
    .map(([userId, p]) => {
      const days = dates.map((d) => p.days.get(d) ?? ZERO);
      const total = days.reduce<ActualTotals>(
        (a, t) => ({
          durationMinutes: a.durationMinutes + t.durationMinutes,
          billableMinutes: a.billableMinutes + t.billableMinutes,
        }),
        ZERO,
      );
      return {
        userId,
        name: p.name,
        days: days.map((t) => shown(t, billingRead)),
        total: shown(total, billingRead),
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    weekStart,
    dates,
    employees,
    complete: viewGrant.scope === "all" && seesAllProjects(actor, registry),
  };
}

// ---------------------------------------------------------------- projects

export interface PlannedSummary {
  /** Only the hour types the viewer may read are present. */
  proposedMinutes?: ProjectPlanned;
  approvedMinutes?: ProjectPlanned;
  estimatedMinutes?: ProjectPlanned;
}

export interface TaskTimeLine {
  id: string;
  code: string;
  name: string;
  /** Visible parent only. */
  parentTaskId: string | null;
  statusCategory: string;
  own: TimeTotals;
  /** Own + visible descendants. */
  subtree: TimeTotals;
  planned: Partial<Record<PlannedField, PlannedResult>>;
  /** Subtree actual − rolled-up estimate (estimates Read only). */
  estimateVariance?: number | null;
}

export interface ProjectTimeSummary {
  project: { id: string; code: string; name: string };
  range: { from: string | null; to: string | null };
  /** False when the viewer's scope may not cover every entry. */
  complete: boolean;
  total: TimeTotals;
  projectLevel: TimeTotals;
  /** Entries on tasks the viewer cannot see (no task names or ids). */
  restrictedTasks: TimeTotals;
  employees: EmployeeTotals[];
  tasks: TaskTimeLine[];
  planned: PlannedSummary;
  /** Actual total − effective estimate (estimates Read only). */
  estimateVariance?: number | null;
  /** Tasks disabled or not visible: task-level figures unavailable. */
  tasksAvailable: boolean;
  /**
   * The viewer's tasks.view scope covers every task of the project (All).
   * Otherwise task lines, subtrees and planned roll-ups cover only the
   * tasks they can see (their entries still count in `restrictedTasks`).
   */
  allTasksVisible: boolean;
}

interface Rollups {
  actual: ReturnType<typeof rollUpActual>;
  planned: Partial<Record<PlannedField, ReturnType<typeof rollUpPlanned>>>;
  projectValues: Partial<Record<PlannedField, number | null>>;
  visible: Map<
    string,
    {
      id: string;
      code: string;
      name: string;
      parentTaskId: string | null;
      statusCategory: string;
    }
  >;
}

async function projectRollups(
  actor: Actor,
  projectId: string,
  range: { from: string | null; to: string | null },
  registry: Registry,
): Promise<Rollups> {
  const scopes = viewScopes(actor, registry);
  // Only visible tasks: the roll-ups never follow a hidden task (rollup.ts).
  const visibleRows = scopes.tasks
    ? await db
        .select({
          id: task.id,
          code: task.code,
          name: task.name,
          parentTaskId: task.parentTaskId,
          statusCategory: task.statusCategory,
        })
        .from(task)
        .where(
          and(
            eq(task.projectId, projectId),
            taskVisibleCondition(actor.userId, scopes.tasks, scopes.projects),
          ),
        )
    : [];
  const visible = new Map(visibleRows.map((t) => [t.id, t]));
  const nodes: TreeNode[] = visibleRows.map((t) => ({
    id: t.id,
    parentId: t.parentTaskId,
    cancelled: t.statusCategory === "cancelled",
  }));
  const grouped = await db
    .select({ taskId: timeEntry.taskId, ...sums })
    .from(timeEntry)
    .where(
      entryWhere(
        actor,
        registry,
        eq(timeEntry.projectId, projectId),
        inRange(range.from, range.to),
      ),
    )
    .groupBy(timeEntry.taskId);
  const own = new Map<string | null, ActualTotals>(
    grouped.map((g) => [g.taskId, totalsOf(g)]),
  );
  const actual = rollUpActual(nodes, own);

  const readable = readablePlannedFields(actor, registry);
  const planned: Rollups["planned"] = {};
  const projectValues: Rollups["projectValues"] = {};
  if (readable.length > 0) {
    const budgets = await db
      .select({
        taskId: timeBudget.taskId,
        proposedMinutes: timeBudget.proposedMinutes,
        approvedMinutes: timeBudget.approvedMinutes,
        estimatedMinutes: timeBudget.estimatedMinutes,
      })
      .from(timeBudget)
      .where(eq(timeBudget.projectId, projectId));
    for (const f of readable) {
      const values = new Map<string, number | null>();
      for (const b of budgets) {
        if (b.taskId === null) projectValues[f] = b[f];
        else if (visible.has(b.taskId)) values.set(b.taskId, b[f]);
      }
      planned[f] = rollUpPlanned(nodes, values);
      if (!(f in projectValues)) projectValues[f] = null;
    }
    if (scopes.tasks !== "all") {
      // Hidden tasks' values are never used, so any value summed from
      // subtasks may miss some: marked partial from the scope alone (it
      // reveals nothing about which tasks exist). Explicit values stand.
      const scoped = (r: PlannedResult): PlannedResult =>
        r.source === "own" ? r : { ...r, partial: true };
      for (const roll of Object.values(planned)) {
        if (!roll) continue;
        for (const [id, r] of roll.tasks) roll.tasks.set(id, scoped(r));
        roll.tasksTotal = scoped(roll.tasksTotal);
      }
    }
  }
  return { actual, planned, projectValues, visible };
}

export async function projectTimeSummary(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<ProjectTimeSummary> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const f = parseInput(projectSummarySchema, input);
  if (f.from && f.to) {
    if (f.from > f.to)
      throw validation("The start date must not be after the end date.");
    assertRange(f.from, f.to);
  }
  const p = await findVisibleProject(db, actor, f.projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  const ref = (await visibleProjects(db, actor, [p.id], registry)).get(p.id);
  if (!ref) throw notFound(PROJECT_NOT_FOUND);
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const r = await projectRollups(
    actor,
    p.id,
    { from: f.from, to: f.to },
    registry,
  );
  const employees = await byEmployee(
    entryWhere(
      actor,
      registry,
      eq(timeEntry.projectId, p.id),
      inRange(f.from, f.to),
    ),
    billingRead,
  );
  const plannedSummary: PlannedSummary = {};
  for (const field of PLANNED_FIELDS) {
    const roll = r.planned[field];
    if (roll)
      plannedSummary[field] = projectPlanned(
        r.projectValues[field] ?? null,
        roll.tasksTotal,
      );
  }
  const estimatesRead = canField(actor, MODULE, "estimates", "read", registry);
  const tasks: TaskTimeLine[] = [...r.visible.values()].map((t) => {
    const a = r.actual.tasks.get(t.id) ?? { own: ZERO, subtree: ZERO };
    const planned: TaskTimeLine["planned"] = {};
    for (const field of PLANNED_FIELDS) {
      const v = r.planned[field]?.tasks.get(t.id);
      if (v) planned[field] = v;
    }
    return {
      id: t.id,
      code: t.code,
      name: t.name,
      parentTaskId:
        t.parentTaskId && r.visible.has(t.parentTaskId) ? t.parentTaskId : null,
      statusCategory: t.statusCategory,
      own: shown(a.own, billingRead),
      subtree: shown(a.subtree, billingRead),
      planned,
      ...(estimatesRead
        ? {
            estimateVariance: variance(
              a.subtree.durationMinutes,
              planned.estimatedMinutes?.minutes ?? null,
            ),
          }
        : {}),
    };
  });
  tasks.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return {
    project: { id: ref.id, code: ref.code, name: ref.name },
    range: { from: f.from, to: f.to },
    complete: await coversWholeProject(db, actor, viewGrant, p),
    total: shown(r.actual.total, billingRead),
    projectLevel: shown(r.actual.projectLevel, billingRead),
    restrictedTasks: shown(r.actual.restrictedTasks, billingRead),
    employees,
    tasks,
    planned: plannedSummary,
    ...(estimatesRead
      ? {
          estimateVariance: variance(
            r.actual.total.durationMinutes,
            plannedSummary.estimatedMinutes?.effective.minutes ?? null,
          ),
        }
      : {}),
    tasksAvailable: viewScopes(actor, registry).tasks !== null,
    allTasksVisible: viewScopes(actor, registry).tasks === "all",
  };
}

export interface TaskTimeSummary {
  task: { id: string; code: string; name: string; projectId: string };
  range: { from: string | null; to: string | null };
  complete: boolean;
  own: TimeTotals;
  subtree: TimeTotals;
  planned: Partial<
    Record<PlannedField, { own: number | null; rolledUp: PlannedResult }>
  >;
  estimateVariance?: number | null;
  /** See ProjectTimeSummary.allTasksVisible. */
  allTasksVisible: boolean;
}

/** One visible task: its own and subtree time and planned hours. */
export async function taskTimeSummary(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<TaskTimeSummary> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const f = parseInput(taskSummarySchema, input);
  if (f.from && f.to) {
    if (f.from > f.to)
      throw validation("The start date must not be after the end date.");
    assertRange(f.from, f.to);
  }
  const t = (await visibleTasks(db, actor, [f.taskId], registry)).get(f.taskId);
  if (!t) throw notFound(TASK_NOT_FOUND);
  const p = await findVisibleProject(db, actor, t.projectId, registry);
  if (!p) throw notFound(TASK_NOT_FOUND);
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const r = await projectRollups(
    actor,
    p.id,
    { from: f.from, to: f.to },
    registry,
  );
  const a = r.actual.tasks.get(t.id) ?? { own: ZERO, subtree: ZERO };
  const ownBudget = await db
    .select({
      proposedMinutes: timeBudget.proposedMinutes,
      approvedMinutes: timeBudget.approvedMinutes,
      estimatedMinutes: timeBudget.estimatedMinutes,
    })
    .from(timeBudget)
    .where(eq(timeBudget.taskId, t.id));
  const planned: TaskTimeSummary["planned"] = {};
  for (const field of PLANNED_FIELDS) {
    const roll = r.planned[field];
    if (!roll) continue;
    planned[field] = {
      own: ownBudget[0]?.[field] ?? null,
      rolledUp: roll.tasks.get(t.id) ?? {
        minutes: null,
        partial: false,
        source: null,
      },
    };
  }
  const estimatesRead = canField(actor, MODULE, "estimates", "read", registry);
  return {
    task: { id: t.id, code: t.code, name: t.name, projectId: p.id },
    range: { from: f.from, to: f.to },
    complete: await coversWholeProject(db, actor, viewGrant, p),
    own: shown(a.own, billingRead),
    subtree: shown(a.subtree, billingRead),
    planned,
    ...(estimatesRead
      ? {
          estimateVariance: variance(
            a.subtree.durationMinutes,
            planned.estimatedMinutes?.rolledUp.minutes ?? null,
          ),
        }
      : {}),
    allTasksVisible: viewScopes(actor, registry).tasks === "all",
  };
}

// ---------------------------------------------------------------- dashboard

export interface DashboardTime {
  today: string;
  weekStart: string;
  myToday: TimeTotals;
  myWeek: TimeTotals;
  /** Visible team time this week (view_reports, scope wider than Own). */
  team: {
    employees: EmployeeTotals[];
    total: TimeTotals;
    complete: boolean;
  } | null;
}

export async function dashboardTimeSummary(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<DashboardTime> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const today = companyToday();
  const weekStart = weekStartOf(today);
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  const mine = (from: string) =>
    db
      .select(sums)
      .from(timeEntry)
      .where(
        entryWhere(
          actor,
          registry,
          eq(timeEntry.userId, actor.userId),
          inRange(from, today),
        ),
      );
  const [[d], [w]] = await Promise.all([mine(today), mine(weekStart)]);
  let team: DashboardTime["team"] = null;
  if (
    viewGrant.scope !== "own" &&
    can(actor, "timesheets.view_reports", registry)
  ) {
    const s = await employeeTimeSummary(
      actor,
      { from: weekStart, to: today },
      registry,
    );
    team = { employees: s.employees, total: s.total, complete: s.complete };
  }
  return {
    today,
    weekStart,
    myToday: shown(totalsOf(d), billingRead),
    myWeek: shown(totalsOf(w), billingRead),
    team,
  };
}

// ---------------------------------------------------------------- finance

export interface FinanceTimeRow {
  entryId: string;
  version: number;
  userId: string;
  projectId: string;
  /** Only when the reader can see the task. */
  taskId: string | null;
  workDate: string;
  durationMinutes: number;
  /** Only with billing Read (null otherwise). */
  billableMinutes: number | null;
  nonBillableMinutes: number | null;
}

/**
 * Read interface for the Finance module: time quantities only (no money).
 * Timesheets owns minutes; Finance owns cost rates, salary snapshots,
 * currencies and profitability, keyed by entry id and version.
 * Needs timesheets.view_reports and timesheets.view at All. Actual
 * (duration) minutes need nothing more; billable and non-billable minutes
 * are returned only with billing Read (null otherwise), so developer costs
 * never require billing access and hourly charges always do.
 * Visible projects only (the own-entry exception does not apply); voided
 * entries excluded; keyset pagination by entry id. A date range (at most
 * 366 days) is required unless `projectId` names one project, which is
 * then read whole.
 *
 * `complete` (every entry of the requested projects is returned):
 *   - projects.view All: true;
 *   - one `projectId` the reader can see: true. Proof: at timesheets.view
 *     All the record scope adds no condition, the base (project visible or
 *     own entry) holds for every entry of a visible project, and the
 *     project condition below holds for all of them; only voided entries
 *     (never counted) are left out. Hidden tasks only null `taskId`;
 *   - otherwise false: hidden projects' rows are left out, never returned.
 *
 * `exec` lets Finance read every page inside its own report transaction
 * (one consistent snapshot); defaults to a plain query.
 */
export async function timeQuantitiesForFinance(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
  exec: DbExecutor = db,
): Promise<{
  rows: FinanceTimeRow[];
  nextAfter: string | null;
  complete: boolean;
}> {
  authorize(actor, "timesheets.view_reports", registry);
  const viewGrant = authorize(actor, "timesheets.view", registry);
  if (viewGrant.scope !== "all") {
    throw forbidden("Finance figures need time entries at the All scope.");
  }
  const billing = canField(actor, MODULE, "billing", "read", registry);
  const f = parseInput(financeQuantitiesSchema, input);
  if (f.from && f.to) assertRange(f.from, f.to);
  const scopes = viewScopes(actor, registry);
  const visibleProject = projectVisibleCondition(actor.userId, scopes.projects);
  const projectCond = sql`exists (select 1 from project where project.id = ${timeEntry.projectId}${
    visibleProject ? sql` and (${visibleProject})` : sql``
  })`;
  let complete = visibleProject === undefined;
  if (!complete && f.projectId) {
    complete = !!(await findVisibleProject(exec, actor, f.projectId, registry));
  }
  const rows = await exec
    .select({
      entryId: timeEntry.id,
      version: timeEntry.version,
      userId: timeEntry.userId,
      projectId: timeEntry.projectId,
      taskId: timeEntry.taskId,
      workDate: timeEntry.workDate,
      durationMinutes: timeEntry.durationMinutes,
      billableMinutes: timeEntry.billableMinutes,
    })
    .from(timeEntry)
    .where(
      entryWhere(
        actor,
        registry,
        projectCond,
        inRange(f.from, f.to),
        f.projectId ? eq(timeEntry.projectId, f.projectId) : undefined,
        f.after ? gt(timeEntry.id, f.after) : undefined,
      ),
    )
    .orderBy(asc(timeEntry.id))
    .limit(FINANCE_PAGE_SIZE + 1);
  const page = rows.slice(0, FINANCE_PAGE_SIZE);
  const tasks = await visibleTasks(
    exec,
    actor,
    page.map((r) => r.taskId),
    registry,
  );
  return {
    rows: page.map((r) => ({
      ...r,
      taskId: r.taskId && tasks.has(r.taskId) ? r.taskId : null,
      billableMinutes: billing ? r.billableMinutes : null,
      nonBillableMinutes: billing
        ? r.durationMinutes - r.billableMinutes
        : null,
    })),
    nextAfter:
      rows.length > FINANCE_PAGE_SIZE ? page[page.length - 1].entryId : null,
    complete,
  };
}

/**
 * Whether the actor may use actual (duration) minutes for Finance figures:
 * the same rule as timeQuantitiesForFinance. False with Timesheets disabled.
 */
export function financeTimeAccess(
  actor: Actor,
  registry: Registry = appRegistry,
): boolean {
  return (
    can(actor, "timesheets.view_reports", registry) &&
    grantOf(actor, "timesheets.view", registry)?.scope === "all"
  );
}

/**
 * Billable minutes per project and work date for hourly charges, summed in
 * the database (timeQuantitiesForFinance gives single entries). Whole
 * projects, voided entries excluded. null = the actor may not read them
 * (no Finance time access, no billing Read, or a project they cannot see):
 * never a partial answer.
 */
export async function billableMinutesForFinance(
  actor: Actor,
  projectIds: readonly string[],
  registry: Registry = appRegistry,
  exec: DbExecutor = db,
): Promise<
  { projectId: string; workDate: string; billableMinutes: number }[] | null
> {
  if (
    !financeTimeAccess(actor, registry) ||
    !canField(actor, MODULE, "billing", "read", registry)
  ) {
    return null;
  }
  const ids = [...new Set(projectIds)];
  if (ids.length === 0) return [];
  const visible = await visibleProjects(exec, actor, ids, registry);
  if (ids.some((id) => !visible.has(id))) return null;
  return exec
    .select({
      projectId: timeEntry.projectId,
      workDate: timeEntry.workDate,
      billableMinutes: sums.billable,
    })
    .from(timeEntry)
    .where(entryWhere(actor, registry, inArray(timeEntry.projectId, ids)))
    .groupBy(timeEntry.projectId, timeEntry.workDate);
}
