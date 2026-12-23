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
import { portalProjectIdSchema, portalTaskIdSchema } from "./validation";

export const PORTAL_PROJECT_PAGE_SIZE = 24;
/** Most tasks on one page, subtasks included; figures count every task. */
export const PORTAL_TASK_LIMIT = 1000;
/** Characters of client notes in a list, which shows three lines of them. */
export const PORTAL_NOTES_PREVIEW = 1000;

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
  /** Complete only for the task whose page is open; shortened in lists. */
  clientNotes: string | null;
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
  /** Page of the top-level tasks, and how many pages they fill. */
  taskPage: number;
  taskPages: number;
  /** A task on this page has more below it than fits; its page has all. */
  moreTasks: boolean;
  milestones: PortalMilestone[] | null;
}

export interface PortalTaskPage {
  project: Pick<PortalProjectRow, "id" | "name" | "archived">;
  /** The visible tasks above it, as in the project's tree, highest first. */
  path: Pick<PortalTask, "id" | "name">[];
  task: PortalTask;
  /** Page of its subtasks, and how many pages they fill. */
  page: number;
  pages: number;
  moreTasks: boolean;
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
    const page = pageWithin(requestedPage, pages);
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

const pageOf = (t: { page: number; pages: number; moreTasks: boolean }) => ({
  page: t.page,
  pages: t.pages,
  moreTasks: t.moreTasks,
});

/** Requested page as a whole number between 1 and `pages`. */
const pageWithin = (requested: number, pages: number) =>
  Math.min(pages, Math.max(1, Math.trunc(requested) || 1));

/**
 * The project's visible tasks as a tree; with `rootId` only that task, with
 * what is below it and the path to it. No such visible task: no tasks.
 *
 * The list (the top-level tasks, or the subtasks of `rootId`) comes in pages
 * of whole tasks with at most PORTAL_TASK_LIMIT tasks each, subtasks
 * included. A task with more below it than that gets a page of its own,
 * shortened; its page lists all of its subtasks. Pages count visible tasks
 * only, so they reveal nothing about internal ones.
 */
async function visibleTasks(
  tx: DbExecutor,
  projectId: string,
  withHours: boolean,
  rootId?: string,
  requestedPage = 1,
): Promise<{
  tasks: PortalTask[];
  path: PortalTaskPage["path"];
  page: number;
  pages: number;
  moreTasks: boolean;
}> {
  // Every visible task, without notes: progress, hours and pages need them.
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
  type Row = (typeof rows)[number];
  const minutes = withHours
    ? await portalTaskMinutes(
        tx,
        projectId,
        rows.map((r) => ({ ...r, cancelled: r.status === "cancelled" })),
      )
    : null;

  // A task whose parent is not in the list is top-level.
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parentOf = (r: Row) => (r.parentId ? byId.get(r.parentId) : undefined);
  const below = Map.groupBy(rows, (r) => parentOf(r)?.id ?? null);

  // Same rule as visibleProgress(): a task counts itself only without a
  // visible subtask, so the top-level tasks add up to the project's figure.
  // `size` is the task and every visible task below it.
  const tallies = new Map<string, LeafCounts & { size: number }>();
  const tally = (r: Row): LeafCounts & { size: number } => {
    let t = tallies.get(r.id);
    if (!t) {
      const subs = below.get(r.id);
      t = subs
        ? subs.map(tally).reduce(
            (a, b) => ({
              leaves: a.leaves + b.leaves,
              completed: a.completed + b.completed,
              cancelled: a.cancelled + b.cancelled,
              size: a.size + b.size,
            }),
            { leaves: 0, completed: 0, cancelled: 0, size: 1 },
          )
        : {
            leaves: 1,
            completed: r.status === "completed" ? 1 : 0,
            cancelled: r.status === "cancelled" ? 1 : 0,
            size: 1,
          };
      tallies.set(r.id, t);
    }
    return t;
  };

  const root = rootId ? byId.get(rootId) : undefined;
  if (rootId && !root)
    return { tasks: [], path: [], page: 1, pages: 1, moreTasks: false };
  const list = below.get(root?.id ?? null) ?? [];
  const starts: number[] = [];
  let used = 0;
  list.forEach((r, i) => {
    const size = tally(r).size;
    if (i === 0 || used + size > PORTAL_TASK_LIMIT) {
      starts.push(i);
      used = 0;
    }
    used += size;
  });
  const pages = Math.max(1, starts.length);
  const page = pageWithin(requestedPage, pages);
  const onPage = list.slice(starts[page - 1] ?? 0, starts[page] ?? list.length);

  // A parent takes its place before its subtasks.
  let seen = 0;
  const shown = new Map<string, PortalTask>();
  const node = (r: Row, subtasks: PortalTask[] = []): PortalTask => {
    const t: PortalTask = {
      id: r.id,
      name: r.name,
      status: r.status,
      startDate: r.startDate,
      dueDate: r.dueDate,
      completedDate: day(r.completedAt),
      milestone: r.milestone,
      clientNotes: null,
      billableMinutes: minutes && (minutes.get(r.id) ?? 0),
      progress: below.has(r.id) ? progressOf(tally(r)) : null,
      subtasks,
    };
    shown.set(r.id, t);
    return t;
  };
  const tree = (siblings: Row[]): PortalTask[] => {
    const out: PortalTask[] = [];
    for (const r of siblings) {
      if (++seen > PORTAL_TASK_LIMIT) break;
      const t = node(r);
      t.subtasks = tree(below.get(r.id) ?? []);
      out.push(t);
    }
    return out;
  };
  const tasks = root ? [node(root, tree(onPage))] : tree(onPage);

  // Notes only of the shown tasks. Lists get the beginning, cut at a space
  // so that no link ends up with a shortened address; the opened task all.
  if (shown.size > 0) {
    const notes = await tx
      .select({
        id: task.id,
        clientNotes: sql<string | null>`case
          when length(${task.clientNotes}) > ${PORTAL_NOTES_PREVIEW}::int
            and ${task.id} is distinct from ${rootId ?? null}::uuid
          then regexp_replace(left(${task.clientNotes}, ${PORTAL_NOTES_PREVIEW}::int), '\\s+\\S*$', '') || ' …'
          else ${task.clientNotes} end`,
      })
      .from(task)
      .where(
        and(
          eq(task.projectId, projectId),
          eq(task.visibility, "client_visible"),
          inArray(task.id, [...shown.keys()]),
          sql`${task.clientNotes} is not null`,
        ),
      );
    for (const n of notes) shown.get(n.id)!.clientNotes = n.clientNotes;
  }

  const path: PortalTaskPage["path"] = [];
  for (let up = root && parentOf(root); up; up = parentOf(up))
    path.unshift({ id: up.id, name: up.name });
  return { tasks, path, page, pages, moreTasks: seen > PORTAL_TASK_LIMIT };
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
  taskPage = 1,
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
    const tree = modules.has("tasks")
      ? await visibleTasks(
          tx,
          p.id,
          modules.has("timesheets"),
          undefined,
          taskPage,
        )
      : null;
    return {
      ...p,
      tasks: tree && tree.tasks,
      taskPage: tree?.page ?? 1,
      taskPages: tree?.pages ?? 1,
      moreTasks: tree?.moreTasks ?? false,
      milestones: modules.has("tasks")
        ? await visibleMilestones(tx, p.id)
        : null,
    };
  });
}

/** One visible task of a visible project, or null for any other id. */
export async function getPortalTask(
  token: string | undefined,
  clientId: string,
  projectId: string,
  taskId: string,
  page = 1,
): Promise<PortalTaskPage | null> {
  const id = portalProjectIdSchema.safeParse(projectId);
  const rootId = portalTaskIdSchema.safeParse(taskId);
  if (!id.success || !rootId.success) return null;
  return inCompany(token, clientId, async (tx, modules) => {
    if (!modules.has("tasks")) return null;
    const [p] = await tx
      .select({
        id: PROJECT_COLUMNS.id,
        name: PROJECT_COLUMNS.name,
        archived: PROJECT_COLUMNS.archived,
      })
      .from(project)
      .where(and(eq(project.id, id.data), visibleProjectsOf(clientId)));
    if (!p) return null;
    const tree = await visibleTasks(
      tx,
      p.id,
      modules.has("timesheets"),
      rootId.data,
      page,
    );
    const [t] = tree.tasks;
    return t ? { project: p, path: tree.path, task: t, ...pageOf(tree) } : null;
  });
}
