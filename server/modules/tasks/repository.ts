// Database access shared by the task and milestone services (T4 onwards).
// No authorization here except the record scope, which every lookup applies;
// the lock helpers authorise the action keys they are given first.
//
// Lock order (plan, "Database"; the triggers of migration 0009 follow it):
//   1. lockActor()          – the actor's employee and role rows, modules
//   2. client  FOR SHARE    – a concurrent client archive waits
//   3. project FOR SHARE    – FOR UPDATE only for project lifecycle and owner
//                             changes, which the Projects services take
//   4. task    FOR UPDATE   – the task being changed
//   5. related tasks FOR SHARE, in id order (parent, predecessors, …)
//   6. status, milestone and employee rows FOR SHARE (employees in id order)
// Out-of-scope and missing tasks, milestones and projects are all NOT_FOUND.
import "server-only";
import {
  type SQL,
  and,
  asc,
  eq,
  inArray,
  isNull,
  notExists,
  sql,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import type { DbExecutor } from "@/db";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { type Grant, authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { rethrowProjectError } from "../projects/repository";
import { project, projectAssignment } from "../projects/schema";
import { projectScopeCondition } from "../projects/scope-sql";
import { taskGuardError } from "./errors";
import { milestone, task, taskStatus } from "./schema";
import { milestonesInVisibleProjects } from "./scope-sql";
import type { LeafCounts } from "./progress";

export const taskColumns = {
  id: task.id,
  code: task.code,
  projectId: task.projectId,
  parentTaskId: task.parentTaskId,
  milestoneId: task.milestoneId,
  name: task.name,
  description: task.description,
  clientNotes: task.clientNotes,
  statusId: task.statusId,
  statusCategory: task.statusCategory,
  priority: task.priority,
  ownerUserId: task.ownerUserId,
  startDate: task.startDate,
  dueDate: task.dueDate,
  completedAt: task.completedAt,
  cancelledAt: task.cancelledAt,
  visibility: task.visibility,
  sortOrder: task.sortOrder,
  version: task.version,
  createdBy: task.createdBy,
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
};

export const milestoneColumns = {
  id: milestone.id,
  projectId: milestone.projectId,
  name: milestone.name,
  description: milestone.description,
  dueDate: milestone.dueDate,
  status: milestone.status,
  completedAt: milestone.completedAt,
  cancelledAt: milestone.cancelledAt,
  visibility: milestone.visibility,
  sortOrder: milestone.sortOrder,
  version: milestone.version,
  createdAt: milestone.createdAt,
  updatedAt: milestone.updatedAt,
};

/** The project row as the task services need it. */
const projectStateColumns = {
  id: project.id,
  clientId: project.clientId,
  ownerUserId: project.ownerUserId,
  statusCategory: project.statusCategory,
  archivedAt: project.archivedAt,
};

export type TaskRecord = NonNullable<
  Awaited<ReturnType<typeof findTaskInScope>>
>;
export type MilestoneRecord = NonNullable<
  Awaited<ReturnType<typeof findMilestoneInScope>>
>;
export type ProjectState = {
  id: string;
  clientId: string;
  ownerUserId: string;
  statusCategory: "open" | "on_hold" | "completed" | "cancelled";
  archivedAt: Date | null;
};

export const ARCHIVED_CLIENT_MESSAGE =
  "This project's client is archived, so its tasks and milestones are read-only. Restore the client first.";
export const ARCHIVED_PROJECT_MESSAGE =
  "This project is archived, so its tasks and milestones are read-only. Restore the project first.";
export const CLOSED_PROJECT_MESSAGE =
  "This project is completed or cancelled, so its tasks and milestones are read-only. Reopen the project first.";
export const STALE_TASK_MESSAGE =
  "This task was changed by someone else. Reload and try again.";
export const STALE_MILESTONE_MESSAGE =
  "This milestone was changed by someone else. Reload and try again.";

type RowLock = "update" | "share";

/**
 * One task inside the grant's scope (tasks.view or tasks.view_activity; the
 * project scope is part of it), optionally locked.
 */
export async function findTaskInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  taskId: string,
  registry: Registry,
  lock?: RowLock,
) {
  const q = tx
    .select(taskColumns)
    .from(task)
    .where(and(eq(task.id, taskId), scopeWhere(actor, grant, registry)))
    .limit(1);
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

/**
 * The milestone condition for an actor who holds tasks.view: milestones of
 * projects inside their projects.view scope (undefined = every milestone).
 */
export function visibleMilestoneCondition(
  actor: Actor,
  registry: Registry,
): SQL | undefined {
  const subject = scopeSubject(actor, registry);
  return milestonesInVisibleProjects(
    subject.userId,
    subject.grantScope("projects.view"),
  );
}

/**
 * One milestone the actor can see, optionally locked. The caller has
 * authorised tasks.view.
 */
export async function findMilestoneInScope(
  tx: DbExecutor,
  actor: Actor,
  milestoneId: string,
  registry: Registry,
  lock?: RowLock,
) {
  const q = tx
    .select(milestoneColumns)
    .from(milestone)
    .where(
      and(
        eq(milestone.id, milestoneId),
        visibleMilestoneCondition(actor, registry),
      ),
    )
    .limit(1);
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

/**
 * One project inside the actor's projects.view scope (the Projects scope
 * rule, read through the grant; never the Projects services), optionally
 * locked. Missing or invisible: undefined.
 */
export async function findVisibleProject(
  tx: DbExecutor,
  actor: Actor,
  projectId: string,
  registry: Registry,
  lock?: RowLock,
): Promise<ProjectState | undefined> {
  const projectsView = scopeSubject(actor, registry).grantScope(
    "projects.view",
  );
  if (projectsView === null) return undefined;
  const q = tx
    .select(projectStateColumns)
    .from(project)
    .where(
      and(
        eq(project.id, projectId),
        projectScopeCondition(actor.userId, projectsView),
      ),
    )
    .limit(1);
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

/** Locks the client row FOR SHARE (step 2). */
export async function lockClientShared(tx: DbExecutor, clientId: string) {
  const [row] = await tx
    .select({ id: client.id, archivedAt: client.archivedAt })
    .from(client)
    .where(eq(client.id, clientId))
    .for("share");
  return row;
}

/**
 * Steps 2–3 for a visible project: its client FOR SHARE, then the project
 * FOR SHARE, re-read inside the actor's projects.view scope. Refuses an
 * archived client or project, and (unless allowClosed) a completed or
 * cancelled project, whose tasks and milestones are read-only.
 */
export async function lockProjectForTasks(
  tx: DbExecutor,
  me: Actor,
  projectId: string,
  registry: Registry,
  opts: { allowClosed?: boolean } = {},
): Promise<ProjectState> {
  const seen = await findVisibleProject(tx, me, projectId, registry);
  if (!seen) throw notFound("Project not found.");
  const clientRow = await lockClientShared(tx, seen.clientId);
  if (!clientRow) throw notFound("Project not found.");
  const locked = await findVisibleProject(tx, me, projectId, registry, "share");
  if (!locked) throw notFound("Project not found.");
  if (clientRow.archivedAt) throw conflict(ARCHIVED_CLIENT_MESSAGE);
  if (locked.archivedAt) throw conflict(ARCHIVED_PROJECT_MESSAGE);
  if (
    !opts.allowClosed &&
    (locked.statusCategory === "completed" ||
      locked.statusCategory === "cancelled")
  ) {
    throw conflict(CLOSED_PROJECT_MESSAGE);
  }
  return locked;
}

/**
 * Start of a mutation inside a project (task creation, milestone creation):
 * re-reads the actor under lock, authorises `keys` and tasks.view, then
 * locks the project's client and the project (lockProjectForTasks).
 */
export async function lockProjectForTaskChange(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  projectId: string,
  registry: Registry,
  opts: { allowClosed?: boolean } = {},
): Promise<{ me: Actor; viewGrant: Grant; project: ProjectState }> {
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  const viewGrant = authorize(me, "tasks.view", registry);
  const locked = await lockProjectForTasks(tx, me, projectId, registry, opts);
  return { me, viewGrant, project: locked };
}

/**
 * Shared start of every task mutation: re-reads the actor under lock,
 * authorises `keys` and tasks.view, finds the task inside the actor's scope,
 * locks its client and project FOR SHARE, then re-reads the task inside the
 * scope FOR UPDATE (an assignment or team membership may have ended while
 * waiting) and applies the version check.
 */
export async function lockTaskForChange(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  taskId: string,
  registry: Registry,
  opts: {
    expectedVersion?: number;
    allowClosedProject?: boolean;
    /**
     * Task rows to lock FOR SHARE before the target (id order), given the
     * task as seen before locking: the shared "related rows first" rule
     * (bulk changes follow it too). The version check catches a target that
     * changed in between.
     */
    sharedFirst?: (seen: TaskRecord) => string[];
  } = {},
): Promise<{
  me: Actor;
  viewGrant: Grant;
  target: TaskRecord;
  project: ProjectState;
}> {
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  const viewGrant = authorize(me, "tasks.view", registry);
  const seen = await findTaskInScope(tx, me, viewGrant, taskId, registry);
  if (!seen) throw notFound("Task not found.");
  const locked = await lockProjectForTasks(tx, me, seen.projectId, registry, {
    allowClosed: opts.allowClosedProject,
  });
  const first = [...new Set(opts.sharedFirst?.(seen) ?? [])]
    .filter((id) => id !== seen.id)
    .sort();
  if (first.length > 0) {
    // Hidden rows included: only locked, never returned.
    await tx
      .select({ id: task.id })
      .from(task)
      .where(inArray(task.id, first))
      .orderBy(asc(task.id))
      .for("share");
  }
  const target = await findTaskInScope(
    tx,
    me,
    viewGrant,
    taskId,
    registry,
    "update",
  );
  if (!target) throw notFound("Task not found.");
  if (
    opts.expectedVersion !== undefined &&
    target.version !== opts.expectedVersion
  ) {
    throw conflict(STALE_TASK_MESSAGE);
  }
  return { me, viewGrant, target, project: locked };
}

/**
 * Shared start of every milestone mutation (tasks.manage_milestones and
 * the like): actor, keys and tasks.view, the milestone inside a visible
 * project, its client and project FOR SHARE, then the milestone FOR UPDATE
 * and the version check.
 */
export async function lockMilestoneForChange(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  milestoneId: string,
  registry: Registry,
  opts: { expectedVersion?: number; allowClosedProject?: boolean } = {},
): Promise<{
  me: Actor;
  target: MilestoneRecord;
  project: ProjectState;
}> {
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  authorize(me, "tasks.view", registry);
  const seen = await findMilestoneInScope(tx, me, milestoneId, registry);
  if (!seen) throw notFound("Milestone not found.");
  const locked = await lockProjectForTasks(tx, me, seen.projectId, registry, {
    allowClosed: opts.allowClosedProject,
  });
  const target = await findMilestoneInScope(
    tx,
    me,
    milestoneId,
    registry,
    "update",
  );
  if (!target) throw notFound("Milestone not found.");
  if (
    opts.expectedVersion !== undefined &&
    target.version !== opts.expectedVersion
  ) {
    throw conflict(STALE_MILESTONE_MESSAGE);
  }
  return { me, target, project: locked };
}

/**
 * Step 5: related tasks of one project (parent, predecessors, successors)
 * FOR SHARE, in id order. They need not be inside the actor's scope (a
 * subtask's parent may be owned by someone else); callers only use them for
 * rule checks and never return them unless the actor can see them. Any id
 * missing from the project: NOT_FOUND.
 */
export async function lockRelatedTasksShared(
  tx: DbExecutor,
  projectId: string,
  taskIds: readonly string[],
) {
  const ids = [...new Set(taskIds)].sort();
  if (ids.length === 0) return [];
  const rows = await tx
    .select({
      id: task.id,
      parentTaskId: task.parentTaskId,
      statusCategory: task.statusCategory,
      ownerUserId: task.ownerUserId,
    })
    .from(task)
    .where(and(eq(task.projectId, projectId), inArray(task.id, ids)))
    .orderBy(asc(task.id))
    .for("share");
  if (rows.length !== ids.length) throw notFound("Task not found.");
  return rows;
}

/** A task status row, optionally locked FOR SHARE (step 6). */
export async function findTaskStatus(
  tx: DbExecutor,
  statusId: string,
  lock = false,
) {
  const q = tx
    .select({
      id: taskStatus.id,
      label: taskStatus.label,
      category: taskStatus.category,
      color: taskStatus.color,
      isActive: taskStatus.isActive,
      isDefault: taskStatus.isDefault,
      sortOrder: taskStatus.sortOrder,
      version: taskStatus.version,
    })
    .from(taskStatus)
    .where(eq(taskStatus.id, statusId))
    .limit(1);
  const rows = lock ? await q.for("share") : await q;
  return rows[0];
}

/** The default task status (active, open category), locked FOR SHARE. */
export async function defaultTaskStatus(tx: DbExecutor) {
  const [row] = await tx
    .select({
      id: taskStatus.id,
      label: taskStatus.label,
      category: taskStatus.category,
    })
    .from(taskStatus)
    .where(and(eq(taskStatus.isDefault, true), eq(taskStatus.isActive, true)))
    .for("share");
  if (!row) throw conflict("No default task status is configured.");
  return row;
}

/** A milestone of the project locked FOR SHARE (step 6), or undefined. */
export async function lockMilestoneShared(
  tx: DbExecutor,
  projectId: string,
  milestoneId: string,
) {
  const [row] = await tx
    .select({
      id: milestone.id,
      status: milestone.status,
      dueDate: milestone.dueDate,
    })
    .from(milestone)
    .where(
      and(eq(milestone.id, milestoneId), eq(milestone.projectId, projectId)),
    )
    .for("share");
  return row;
}

/**
 * Employee rows FOR SHARE in id order (step 6): a concurrent deactivation
 * waits for this transaction, or is seen after it commits. Returns each
 * employee's status by user id.
 */
export async function lockEmployeesShared(
  tx: DbExecutor,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)].sort();
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ userId: employee.userId, status: employee.status })
    .from(employee)
    .where(inArray(employee.userId, ids))
    .orderBy(asc(employee.userId))
    .for("share");
  return new Map(rows.map((r) => [r.userId, r.status]));
}

/**
 * Translates any error of a task or milestone transaction: AppErrors pass
 * through, task trigger messages and constraints get friendly messages, then
 * the project messages, then the generic translation (no database details).
 */
export function rethrowTaskError(e: unknown): never {
  const err = taskGuardError(e);
  if (err) throw err;
  rethrowProjectError(e);
}

/**
 * Leaf-task counts (C4: tasks without subtasks, so nothing is counted twice)
 * grouped by a task column (milestone_id, project_id). `where` is applied to
 * the counted tasks; pass the viewer's task scope so counts never include
 * tasks they cannot see. Rows with a null key are skipped.
 */
export async function leafCounts(
  tx: DbExecutor,
  groupBy: AnyPgColumn,
  where: SQL | undefined,
): Promise<Map<string, LeafCounts>> {
  const child = alias(task, "leaf_child");
  const rows = await tx
    .select({
      key: sql<string | null>`${groupBy}`,
      leaves: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${task.statusCategory} = 'completed')::int`,
      cancelled: sql<number>`count(*) filter (where ${task.statusCategory} = 'cancelled')::int`,
    })
    .from(task)
    .where(
      and(
        where,
        notExists(
          tx
            .select({ one: sql`1` })
            .from(child)
            .where(eq(child.parentTaskId, task.id)),
        ),
      ),
    )
    .groupBy(groupBy);
  const out = new Map<string, LeafCounts>();
  for (const r of rows) {
    if (r.key === null) continue;
    out.set(r.key, {
      leaves: Number(r.leaves),
      completed: Number(r.completed),
      cancelled: Number(r.cancelled),
    });
  }
  return out;
}

/**
 * Current project team members among `userIds`, their team assignment rows
 * locked FOR SHARE (as the database's eligibility check does), so a
 * concurrent team removal waits for this transaction or is seen.
 */
export async function lockCurrentTeam(
  tx: DbExecutor,
  projectId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(userIds)].sort();
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ userId: projectAssignment.userId })
    .from(projectAssignment)
    .where(
      and(
        eq(projectAssignment.projectId, projectId),
        inArray(projectAssignment.userId, ids),
        isNull(projectAssignment.removedAt),
      ),
    )
    .orderBy(asc(projectAssignment.id))
    .for("share");
  return new Set(rows.map((r) => r.userId));
}

/**
 * Eligibility (C3) of employees in a project, checked under lock: active and
 * the project owner or a current team member. Locks the employee rows FOR
 * SHARE (id order, project owner included) and the team assignments FOR
 * SHARE. Refuses with the database's wording when the project owner is
 * inactive (older projects): no task can be created there.
 */
export async function lockEligibility(
  tx: DbExecutor,
  project: Pick<ProjectState, "id" | "ownerUserId">,
  userIds: readonly string[],
): Promise<{ ownerActive: boolean; eligible: Set<string> }> {
  const statuses = await lockEmployeesShared(tx, [
    project.ownerUserId,
    ...userIds,
  ]);
  const team = await lockCurrentTeam(tx, project.id, userIds);
  const eligible = new Set(
    userIds.filter(
      (u) =>
        statuses.get(u) === "active" &&
        (u === project.ownerUserId || team.has(u)),
    ),
  );
  return {
    ownerActive: statuses.get(project.ownerUserId) === "active",
    eligible,
  };
}

/** The project's deadline (warnings only). */
export async function projectDeadline(
  tx: DbExecutor,
  projectId: string,
): Promise<string | null> {
  const [r] = await tx
    .select({ deadline: project.deadline })
    .from(project)
    .where(eq(project.id, projectId));
  return r?.deadline ?? null;
}
