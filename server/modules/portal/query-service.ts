// What a client sees of their projects. Read only: there is no way to change
// anything here.
//
// Each function checks everything itself, in one snapshot with the data:
// session, portal module, client portal, archive and access
// (readPortalSession), then the project's client and visibility, and the
// visibility of each task and milestone. It returns null for every refusal,
// so a hidden project looks like one that does not exist.
//
// Leaks to keep out:
// - only the listed columns are selected, never a whole row. Descriptions,
//   internal notes, cancellation reasons, status labels, employees, codes,
//   prices and approved hours are not among them;
// - an internal parent or milestone is simply absent: no marker, no count.
import "server-only";
import { and, asc, count, eq, inArray, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DbExecutor, db } from "@/db";
import { companyDate } from "@/lib/company-time";
import { project, type ProjectStatusCategory } from "../projects/schema";
import { type LeafCounts, type Progress, progressOf } from "../tasks/progress";
import { type MilestoneStatus, milestone, task } from "../tasks/schema";
import {
  portalProjectMinutes,
  portalTaskMinutes,
} from "../timesheets/public-api";
import { enabledModules, readPortalSession } from "./session-service";
import { portalProjectIdSchema } from "./validation";

export const PORTAL_PROJECT_PAGE_SIZE = 24;
/** Tasks shown on one page; figures always count every visible task. */
export const PORTAL_TASK_LIMIT = 1000;

const NO_TASKS = progressOf({ leaves: 0, completed: 0, cancelled: 0 });

const SNAPSHOT = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export interface PortalProjectRow {
  id: string;
  name: string;
  /** The fixed category: custom status labels may hold internal wording. */
  status: ProjectStatusCategory;
  startDate: string | null;
  deadline: string | null;
  completedDate: string | null;
  archived: boolean;
  /** null = the Tasks module is off. */
  progress: Progress | null;
  /** null = the Timesheets module is off. */
  billableMinutes: number | null;
}

export interface PortalProjectPage {
  rows: PortalProjectRow[];
  total: number;
  page: number;
  pages: number;
}

export interface PortalTask {
  id: string;
  name: string;
  status: ProjectStatusCategory;
  startDate: string | null;
  dueDate: string | null;
  completedDate: string | null;
  /** Name of its milestone, when that is visible too. */
  milestone: string | null;
  /** Its own time and that of its visible subtasks. */
  billableMinutes: number | null;
  /** Of its visible subtasks, at every level; null = it has none. */
  progress: Progress | null;
  subtasks: PortalTask[];
}

export interface PortalMilestone {
  id: string;
  name: string;
  status: MilestoneStatus;
  dueDate: string | null;
  completedDate: string | null;
}

export interface PortalProject extends PortalProjectRow {
  clientNotes: string | null;
  /** null = the Tasks module is off. */
  tasks: PortalTask[] | null;
  moreTasks: boolean;
  milestones: PortalMilestone[] | null;
}

async function inCompany<T>(
  token: string | undefined,
  clientId: string,
  read: (tx: DbExecutor, modules: Set<string>) => Promise<T | null>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const session = await readPortalSession(token, tx);
    if (!session?.companies.some((c) => c.id === clientId)) return null;
    return read(tx, await enabledModules(tx));
  }, SNAPSHOT);
}

const PROJECT_COLUMNS = {
  id: project.id,
  name: project.name,
  status: project.statusCategory,
  startDate: project.plannedStartDate,
  deadline: project.deadline,
  completedDate: project.actualCompletionDate,
  archived: sql<boolean>`${project.archivedAt} is not null`,
};

const visibleProjectsOf = (clientId: string) =>
  and(eq(project.clientId, clientId), eq(project.visibility, "client_visible"));

/**
 * Progress per project from its visible leaf tasks: tasks without a visible
 * subtask. An internal subtask does not count and does not make its parent
 * a branch. The rest (cancelled, empty, rounding) is progressOf().
 */
async function visibleProgress(
  tx: DbExecutor,
  projectIds: string[],
): Promise<Map<string, Progress>> {
  if (projectIds.length === 0) return new Map();
  const child = alias(task, "visible_child");
  const rows = await tx
    .select({
      projectId: task.projectId,
      leaves: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${task.statusCategory} = 'completed')::int`,
      cancelled: sql<number>`count(*) filter (where ${task.statusCategory} = 'cancelled')::int`,
    })
    .from(task)
    .where(
      and(
        inArray(task.projectId, projectIds),
        eq(task.visibility, "client_visible"),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(child)
            .where(
              and(
                eq(child.parentTaskId, task.id),
                eq(child.visibility, "client_visible"),
              ),
            ),
        ),
      ),
    )
    .groupBy(task.projectId);
  return new Map(rows.map((r) => [r.projectId, progressOf(r)]));
}

async function withFigures<T extends { id: string }>(
  tx: DbExecutor,
  modules: Set<string>,
  rows: T[],
): Promise<(T & Pick<PortalProjectRow, "progress" | "billableMinutes">)[]> {
  const ids = rows.map((r) => r.id);
  const progress = modules.has("tasks") ? await visibleProgress(tx, ids) : null;
  const minutes = modules.has("timesheets")
    ? await portalProjectMinutes(tx, ids)
    : null;
  return rows.map((r) => ({
    ...r,
    progress: progress && (progress.get(r.id) ?? NO_TASKS),
    billableMinutes: minutes && (minutes.get(r.id) ?? 0),
  }));
}

/** Visible projects of one company: current first, then closed, then archived. */
export async function listPortalProjects(
  token: string | undefined,
  clientId: string,
  requestedPage = 1,
): Promise<PortalProjectPage | null> {
  return inCompany(token, clientId, async (tx, modules) => {
    const where = visibleProjectsOf(clientId);
    const [{ total }] = await tx
      .select({ total: count() })
      .from(project)
      .where(where);
    const pages = Math.max(1, Math.ceil(total / PORTAL_PROJECT_PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, requestedPage));
    const rows = await tx
      .select(PROJECT_COLUMNS)
      .from(project)
      .where(where)
      .orderBy(
        sql`${project.archivedAt} is not null`,
        sql`${project.statusCategory} in ('completed', 'cancelled')`,
        sql`lower(${project.name})`,
        asc(project.id),
      )
      .limit(PORTAL_PROJECT_PAGE_SIZE)
      .offset((page - 1) * PORTAL_PROJECT_PAGE_SIZE);
    return { rows: await withFigures(tx, modules, rows), total, page, pages };
  });
}

const day = (at: Date | null) => at && companyDate(at);

async function visibleTasks(
  tx: DbExecutor,
  projectId: string,
  withHours: boolean,
): Promise<Pick<PortalProject, "tasks" | "moreTasks">> {
  const rows = await tx
    .select({
      id: task.id,
      parentId: task.parentTaskId,
      name: task.name,
      status: task.statusCategory,
      startDate: task.startDate,
      dueDate: task.dueDate,
      completedAt: task.completedAt,
      milestone: milestone.name,
    })
    .from(task)
    .leftJoin(
      milestone,
      and(
        eq(milestone.id, task.milestoneId),
        eq(milestone.visibility, "client_visible"),
      ),
    )
    .where(
      and(eq(task.projectId, projectId), eq(task.visibility, "client_visible")),
    )
    .orderBy(asc(task.sortOrder), asc(task.createdAt), asc(task.id));
  const minutes = withHours
    ? await portalTaskMinutes(
        tx,
        projectId,
        rows.map((r) => ({ ...r, cancelled: r.status === "cancelled" })),
      )
    : null;

  // A task whose parent is not in the list is top-level.
  const ids = new Set(rows.map((r) => r.id));
  const below = Map.groupBy(rows, (r) =>
    r.parentId && ids.has(r.parentId) ? r.parentId : null,
  );
  // Same rule as visibleProgress(): a task counts itself only without a
  // visible subtask, so the top-level tasks add up to the project's figure.
  let shown = 0;
  const build = (
    parent: string | null,
  ): { tasks: PortalTask[]; counts: LeafCounts } => {
    const tasks: PortalTask[] = [];
    const counts: LeafCounts = { leaves: 0, completed: 0, cancelled: 0 };
    for (const r of below.get(parent) ?? []) {
      // A parent takes its place before its subtasks; all are counted.
      const fits = shown < PORTAL_TASK_LIMIT;
      if (fits) shown += 1;
      const under = build(r.id);
      const leaf = !below.has(r.id);
      const own = leaf
        ? {
            leaves: 1,
            completed: r.status === "completed" ? 1 : 0,
            cancelled: r.status === "cancelled" ? 1 : 0,
          }
        : under.counts;
      counts.leaves += own.leaves;
      counts.completed += own.completed;
      counts.cancelled += own.cancelled;
      if (!fits) continue;
      tasks.push({
        id: r.id,
        name: r.name,
        status: r.status,
        startDate: r.startDate,
        dueDate: r.dueDate,
        completedDate: day(r.completedAt),
        milestone: r.milestone,
        billableMinutes: minutes && (minutes.get(r.id) ?? 0),
        progress: leaf ? null : progressOf(own),
        subtasks: under.tasks,
      });
    }
    return { tasks, counts };
  };
  return {
    tasks: build(null).tasks,
    moreTasks: rows.length > PORTAL_TASK_LIMIT,
  };
}

async function visibleMilestones(
  tx: DbExecutor,
  projectId: string,
): Promise<PortalMilestone[]> {
  const rows = await tx
    .select({
      id: milestone.id,
      name: milestone.name,
      status: milestone.status,
      dueDate: milestone.dueDate,
      completedAt: milestone.completedAt,
    })
    .from(milestone)
    .where(
      and(
        eq(milestone.projectId, projectId),
        eq(milestone.visibility, "client_visible"),
      ),
    )
    .orderBy(
      asc(milestone.sortOrder),
      asc(milestone.createdAt),
      asc(milestone.id),
    );
  return rows.map(({ completedAt, ...r }) => ({
    ...r,
    completedDate: day(completedAt),
  }));
}

/** One visible project of the company, or null for any other id. */
export async function getPortalProject(
  token: string | undefined,
  clientId: string,
  projectId: string,
): Promise<PortalProject | null> {
  const id = portalProjectIdSchema.safeParse(projectId);
  if (!id.success) return null;
  return inCompany(token, clientId, async (tx, modules) => {
    const found = await tx
      .select({ ...PROJECT_COLUMNS, clientNotes: project.clientNotes })
      .from(project)
      .where(and(eq(project.id, id.data), visibleProjectsOf(clientId)));
    const [p] = await withFigures(tx, modules, found);
    if (!p) return null;
    return {
      ...p,
      ...(modules.has("tasks")
        ? await visibleTasks(tx, p.id, modules.has("timesheets"))
        : { tasks: null, moreTasks: false }),
      milestones: modules.has("tasks")
        ? await visibleMilestones(tx, p.id)
        : null,
    };
  });
}
