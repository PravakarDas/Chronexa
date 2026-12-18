// Task dependencies (T9, D7): finish-to-start. The successor cannot be
// completed while a predecessor is open (open or on-hold). No date shifting.
//
// Rules (service and database, migration 0009):
// - tasks.manage_dependencies on the successor, which the actor can see;
//   the predecessor must be visible too (out-of-scope = not found) and in
//   the same project;
// - no dependency on itself, on an ancestor or a descendant (either way),
//   no cycle, at most 50 predecessors per task, no duplicate;
// - the successor's project must be writable (not completed, cancelled or
//   archived; client not archived);
// - removing deletes the association row and is audited (the rows are
//   associations, the only rows the module deletes).
// Audit entries are on the successor (`task.dependency_added`,
// `task.dependency_removed`) and record only task ids: a reader who cannot
// see the other task gets no reference to it (audit redaction).
//
// Lock order (repository.ts): actor → client FOR SHARE → project FOR SHARE →
// successor and predecessor FOR SHARE in ascending id order (the task rows
// are not changed, so no FOR UPDATE; see lockForDependency). The database trigger then
// takes the per-project tree lock and checks everything again with a fresh
// snapshot, so two concurrent additions cannot create a cycle.
import "server-only";
import { and, asc, eq, ilike, notInArray, or, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  MAX_TASK_DEPENDENCIES,
  MAX_TASK_DEPTH,
  TASK_DB_MESSAGES,
} from "./constants";
import { TASK_GUARD_MESSAGES } from "./errors";
import {
  findTaskInScope,
  lockProjectForTasks,
  lockRelatedTasksShared,
  rethrowTaskError,
} from "./repository";
import {
  type TaskStatusCategory,
  task,
  taskDependency,
  taskStatus,
} from "./schema";
import {
  addDependencySchema,
  dependencyOptionsSchema,
  removeDependencySchema,
  taskIdSchema,
} from "./validation";

const KEY = "tasks.manage_dependencies";

export const SELF_DEPENDENCY_MESSAGE = "A task cannot depend on itself.";
export const CROSS_PROJECT_MESSAGE =
  "A task can only depend on tasks of the same project.";
export const DUPLICATE_DEPENDENCY_MESSAGE = "This dependency already exists.";
export const TREE_DEPENDENCY_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.dependencyTree];
export const CYCLE_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.dependencyCycle];
export const LIMIT_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.dependencyLimit];

/** Ancestors and descendants of a task (bounded walks; the tree is acyclic). */
async function treeRelatives(
  tx: DbExecutor,
  taskId: string,
): Promise<Set<string>> {
  const r = await tx.execute<{ id: string }>(sql`
    with recursive
      up(id, parent, lvl) as (
        select ${task.id}, ${task.parentTaskId}, 0 from ${task} where ${task.id} = ${taskId}
        union all
        select t.id, t.parent_task_id, up.lvl + 1
          from ${task} t join up on t.id = up.parent
         where up.lvl <= ${MAX_TASK_DEPTH + 1}
      ),
      down(id, depth) as (
        select ${task.id}, 0 from ${task} where ${task.id} = ${taskId}
        union all
        select t.id, down.depth + 1
          from ${task} t join down on t.parent_task_id = down.id
         where down.depth <= ${MAX_TASK_DEPTH + 1}
      )
    select id from up where id <> ${taskId}
    union
    select id from down where id <> ${taskId}`);
  return new Set(r.rows.map((x) => x.id));
}

/** Tasks that (transitively) depend on `taskId` (its successors), and itself. */
async function reachableSuccessors(
  tx: DbExecutor,
  taskId: string,
): Promise<Set<string>> {
  const r = await tx.execute<{ id: string }>(sql`
    with recursive reach(id) as (
      select ${taskId}::uuid
      union
      select d.successor_task_id
        from ${taskDependency} d join reach r on d.predecessor_task_id = r.id
    )
    select id from reach`);
  return new Set(r.rows.map((x) => x.id));
}

/**
 * Shared start of a dependency change. Dependency rows never update the
 * task rows, so the tasks are locked FOR SHARE, never FOR UPDATE: the
 * actor under lock, KEY and tasks.view, the successor in scope, its client
 * and project FOR SHARE (refusing read-only projects), then the successor
 * and the predecessor (if any) FOR SHARE in ascending id order, re-read
 * inside the actor's scope. Two opposite additions therefore never wait for
 * each other's row locks; the database trigger serialises them with the
 * per-project tree lock and refuses the second as a cycle.
 */
async function lockForDependency(
  tx: DbExecutor,
  actor: Actor,
  successorId: string,
  predecessorId: string | null,
  registry: Registry,
) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, KEY, registry);
  const viewGrant = authorize(me, "tasks.view", registry);
  const seen = await findTaskInScope(tx, me, viewGrant, successorId, registry);
  if (!seen) throw notFound("Task not found.");
  const seenPred = predecessorId
    ? await findTaskInScope(tx, me, viewGrant, predecessorId, registry)
    : null;
  if (predecessorId && !seenPred) throw notFound("Task not found.");
  if (seenPred && seenPred.projectId !== seen.projectId) {
    throw conflict(CROSS_PROJECT_MESSAGE, { field: "predecessorTaskId" });
  }
  await lockProjectForTasks(tx, me, seen.projectId, registry);
  await lockRelatedTasksShared(
    tx,
    seen.projectId,
    predecessorId ? [successorId, predecessorId] : [successorId],
  );
  // Re-read inside the scope: an assignment may have ended while waiting.
  const target = await findTaskInScope(
    tx,
    me,
    viewGrant,
    successorId,
    registry,
  );
  const pred = predecessorId
    ? await findTaskInScope(tx, me, viewGrant, predecessorId, registry)
    : null;
  if (!target || (predecessorId && !pred)) throw notFound("Task not found.");
  return { me, target, pred };
}

export async function addDependency(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ dependencyId: string }> {
  authorize(actor, KEY, registry);
  const data = parseInput(addDependencySchema, input);
  if (data.taskId === data.predecessorTaskId) {
    throw conflict(SELF_DEPENDENCY_MESSAGE, { field: "predecessorTaskId" });
  }
  try {
    return await db.transaction(async (tx) => {
      const locked = await lockForDependency(
        tx,
        actor,
        data.taskId,
        data.predecessorTaskId,
        registry,
      );
      const { me, target } = locked;
      const pred = locked.pred!;

      const [dup] = await tx
        .select({ id: taskDependency.id })
        .from(taskDependency)
        .where(
          and(
            eq(taskDependency.predecessorTaskId, pred.id),
            eq(taskDependency.successorTaskId, target.id),
          ),
        );
      if (dup) throw conflict(DUPLICATE_DEPENDENCY_MESSAGE);
      if ((await treeRelatives(tx, target.id)).has(pred.id)) {
        throw conflict(TREE_DEPENDENCY_MESSAGE, { field: "predecessorTaskId" });
      }
      if ((await reachableSuccessors(tx, target.id)).has(pred.id)) {
        throw conflict(CYCLE_MESSAGE, { field: "predecessorTaskId" });
      }
      const [{ n }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(taskDependency)
        .where(eq(taskDependency.successorTaskId, target.id));
      if (Number(n) >= MAX_TASK_DEPENDENCIES) throw conflict(LIMIT_MESSAGE);

      const [row] = await tx
        .insert(taskDependency)
        .values({
          projectId: target.projectId,
          predecessorTaskId: pred.id,
          successorTaskId: target.id,
          createdBy: me.userId,
        })
        .returning({ id: taskDependency.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.dependency_added",
        entityType: "task",
        entityId: target.id,
        after: { dependencyId: row.id, predecessorTaskId: pred.id },
        context: auditContext(me),
      });
      return { dependencyId: row.id };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function removeDependency(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ removed: true }> {
  authorize(actor, KEY, registry);
  const data = parseInput(removeDependencySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockForDependency(
        tx,
        actor,
        data.taskId,
        null,
        registry,
      );
      const [dep] = await tx
        .select({
          id: taskDependency.id,
          predecessorTaskId: taskDependency.predecessorTaskId,
        })
        .from(taskDependency)
        .where(
          and(
            eq(taskDependency.id, data.dependencyId),
            eq(taskDependency.successorTaskId, target.id),
          ),
        )
        .for("update");
      if (!dep) throw notFound("Dependency not found.");
      await tx.delete(taskDependency).where(eq(taskDependency.id, dep.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.dependency_removed",
        entityType: "task",
        entityId: target.id,
        before: {
          dependencyId: dep.id,
          predecessorTaskId: dep.predecessorTaskId,
        },
        context: auditContext(me),
      });
      return { removed: true as const };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

// ---------------------------------------------------------------- read

export interface DependencyTaskView {
  dependencyId: string;
  id: string;
  code: string;
  name: string;
  status: { label: string; category: TaskStatusCategory; color: string };
  open: boolean;
}

export interface TaskDependencies {
  /** Predecessors the viewer can see (this task waits for them). */
  blockedBy: DependencyTaskView[];
  /** Successors the viewer can see (they wait for this task). */
  blocking: DependencyTaskView[];
  /**
   * Whether predecessors / successors exist outside the viewer's scope. No
   * counts and no names of tasks the viewer cannot see.
   */
  hiddenBlockedBy: boolean;
  hiddenBlocking: boolean;
  /** An open predecessor exists (visible or not): completion is blocked. */
  completionBlocked: boolean;
  canManage: boolean;
}

/**
 * Dependencies of a task the actor can see (tasks.view). Tasks outside the
 * actor's scope are never named or counted; only their existence is flagged.
 */
export async function taskDependencies(
  actor: Actor,
  taskId: string,
  registry: Registry = appRegistry,
): Promise<TaskDependencies> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(taskIdSchema, taskId);
  const t = await findTaskInScope(db, actor, viewGrant, id, registry);
  if (!t) throw notFound("Task not found.");
  const scope = scopeWhere(actor, viewGrant, registry);
  const visibleSql = scope ? sql`(${scope})` : sql`true`;
  const rows = await db
    .select({
      dependencyId: taskDependency.id,
      predecessorTaskId: taskDependency.predecessorTaskId,
      successorTaskId: taskDependency.successorTaskId,
      id: task.id,
      code: task.code,
      name: task.name,
      statusLabel: taskStatus.label,
      statusCategory: task.statusCategory,
      statusColor: taskStatus.color,
      visible: sql<boolean>`${visibleSql}`,
    })
    .from(taskDependency)
    .innerJoin(
      task,
      or(
        and(
          eq(taskDependency.successorTaskId, id),
          eq(task.id, taskDependency.predecessorTaskId),
        ),
        and(
          eq(taskDependency.predecessorTaskId, id),
          eq(task.id, taskDependency.successorTaskId),
        ),
      ),
    )
    .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .orderBy(asc(task.code));
  const view = (r: (typeof rows)[number]): DependencyTaskView => ({
    dependencyId: r.dependencyId,
    id: r.id,
    code: r.code,
    name: r.name,
    status: {
      label: r.statusLabel,
      category: r.statusCategory,
      color: r.statusColor,
    },
    open: r.statusCategory === "open" || r.statusCategory === "on_hold",
  });
  const preds = rows.filter((r) => r.successorTaskId === id);
  const succs = rows.filter((r) => r.predecessorTaskId === id);
  const project = await db.execute<{ category: string; archived: boolean }>(
    sql`select p.status_category as category, p.archived_at is not null as archived
          from project p where p.id = ${t.projectId}`,
  );
  const writable =
    project.rows[0] &&
    !project.rows[0].archived &&
    (project.rows[0].category === "open" ||
      project.rows[0].category === "on_hold");
  return {
    blockedBy: preds.filter((r) => r.visible).map(view),
    blocking: succs.filter((r) => r.visible).map(view),
    hiddenBlockedBy: preds.some((r) => !r.visible),
    hiddenBlocking: succs.some((r) => !r.visible),
    completionBlocked: preds.some(
      (r) => r.statusCategory === "open" || r.statusCategory === "on_hold",
    ),
    canManage: !!writable && can(actor, KEY, registry),
  };
}

export interface DependencyOption {
  value: string;
  label: string;
}

/**
 * Tasks the actor may choose as a predecessor of `taskId`: visible tasks of
 * the same project, excluding the task itself, its ancestors and
 * descendants, existing predecessors and tasks that would close a cycle.
 * At most 50, searchable by code or name.
 */
export async function dependencyOptions(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<DependencyOption[]> {
  authorize(actor, KEY, registry);
  const viewGrant = authorize(actor, "tasks.view", registry);
  const f = parseInput(dependencyOptionsSchema, input);
  const t = await findTaskInScope(db, actor, viewGrant, f.taskId, registry);
  if (!t) throw notFound("Task not found.");
  const excluded = new Set<string>([
    t.id,
    ...(await treeRelatives(db, t.id)),
    ...(await reachableSuccessors(db, t.id)),
  ]);
  const existing = await db
    .select({ id: taskDependency.predecessorTaskId })
    .from(taskDependency)
    .where(eq(taskDependency.successorTaskId, t.id));
  for (const e of existing) excluded.add(e.id);
  const term = f.search
    ? `%${f.search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`
    : null;
  const rows = await db
    .select({ id: task.id, code: task.code, name: task.name })
    .from(task)
    .where(
      and(
        eq(task.projectId, t.projectId),
        scopeWhere(actor, viewGrant, registry),
        notInArray(task.id, [...excluded]),
        term ? or(ilike(task.code, term), ilike(task.name, term)) : undefined,
      ),
    )
    .orderBy(sql`length(${task.code})`, asc(task.code))
    .limit(50);
  return rows.map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` }));
}
