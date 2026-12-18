// Bulk task operations (T14, approved 2026-12-17): status, priority,
// assignee, milestone, for at most BULK_TASK_LIMIT (100) tasks at once.
//
// - The same permission rules as the single-task actions
//   (tasks.change_status + tasks.cancel for cancelling, tasks.update for
//   priority and milestone, tasks.assign for assignees), checked for every
//   task under lock.
// - Every task must be inside the actor's scope (task scope and
//   projects.view scope). One missing or out-of-scope id fails the whole
//   request with the same not-found as a single missing task.
// - All or nothing: the first refused task rolls the transaction back; the
//   error names that task's code (ids the actor can see only).
// - One audit entry per changed task; unchanged tasks (already that
//   priority, milestone or assignee) are skipped silently.
// - Status: never cascades. Cancelling a task with open subtasks is refused
//   (cancel it on its own page to choose). Completing still needs closed
//   subtasks and predecessors. The open-subtask choice is per task only.
// - Assignee: only open tasks (approved: completed and cancelled tasks get
//   no new assignees), and only eligible employees (owner or team member);
//   bulk never adds anyone to a project team.
// - Milestone: an open milestone of the tasks' project; every selected task
//   must belong to that project. Null removes the milestone link.
//
// Lock order (lockBulk, revised 2026-12-18): actor → the bulk advisory lock
// of every project (id order) → every client FOR SHARE (id order) → every
// project FOR SHARE (id order) → first pass, in id order: related task rows
// that are not selected (parents of reopened tasks, predecessors of
// completed tasks) FOR SHARE, and selected parents of selected closed tasks
// FOR UPDATE → every selected task FOR UPDATE (id order) → statuses,
// milestone, employee rows FOR SHARE. Single reopenings lock the parent
// before the task (the same "related rows first" rule).
//
// Tested for the waits found in the reviews (a parent completed, cancelled,
// moved or reopened under; a predecessor changed; a selected parent and
// child while the child is reopened on its own; two bulk changes). NOT
// deadlock-free for every combination: a single move locks the moved task
// before its new parent, so a bulk change selecting both can still form a
// cycle. Closing that needs one id-ordered locking protocol across every
// task service (including the rows the 0009 triggers lock), which is a
// larger change. PostgreSQL detects such a cycle and rolls one transaction
// back whole; it is reported as a retryable conflict ("Another change
// happened at the same time. Please try again."), nothing written.
//
// Optimistic concurrency: the request carries the version of every selected
// task as the user saw it. Once every lock is held, and before any write,
// every task's current version must match; one changed task refuses the
// whole request (BULK_STALE_MESSAGE, naming the changed tasks' codes, all
// inside the actor's scope). Each change is then re-validated under the
// locks as well.
import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, type Grant } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  isAppError,
  notFound,
} from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { userNames } from "../projects/repository";
import { project } from "../projects/schema";
import {
  CLOSED_TASK_ASSIGN_MESSAGE,
  NOT_ON_TEAM_MESSAGE,
} from "./assignment-service";
import { OPEN_TASK_CATEGORIES, TASK_DB_MESSAGES } from "./constants";
import { TASK_GUARD_MESSAGES } from "./errors";
import { applyTaskStatusChange } from "./lifecycle-service";
import {
  type ProjectState,
  type TaskRecord,
  findTaskStatus,
  lockClientShared,
  lockEligibility,
  lockEmployeesShared,
  lockMilestoneShared,
  lockProjectForTasks,
  rethrowTaskError,
  taskColumns,
} from "./repository";
import {
  type TaskStatusCategory,
  task,
  taskAssignment,
  taskDependency,
} from "./schema";
import {
  bulkAssignSchema,
  bulkMilestoneSchema,
  bulkPrioritySchema,
  bulkStatusSchema,
} from "./validation";

export const BULK_NOT_FOUND_MESSAGE = "Task not found.";
export const BULK_STALE_MESSAGE =
  "Some selected tasks were changed by someone else since you selected them. Refresh the list and try again. Nothing was changed.";
export const BULK_ONE_PROJECT_MESSAGE =
  "A milestone belongs to one project. Select tasks of that project only.";
const MILESTONE_CLOSED = TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.milestoneClosed];

export interface BulkResult {
  /** Tasks changed (one audit entry each). */
  changed: number;
  /** Tasks that already had the requested value. */
  unchanged: number;
}

interface Locked {
  me: Actor;
  viewGrant: Grant;
  tasks: TaskRecord[];
  projects: Map<string, ProjectState>;
}

/**
 * Rows a bulk status change will lock beyond the selected tasks (the 0009
 * trigger takes them FOR SHARE while each task is updated): the parent of
 * every selected task that is reopened, and every predecessor of every
 * selected task that is completed.
 */
interface RelatedRows {
  reopening: boolean;
  completing: boolean;
}

/**
 * Locks everything a bulk change needs, in the documented order, and
 * re-reads the tasks inside the actor's scope under lock:
 *
 *   actor → the bulk advisory lock of every project (id order) → clients
 *   FOR SHARE (id order) → projects FOR SHARE (id order) → related task
 *   rows that are not selected FOR SHARE (id order) → selected tasks FOR
 *   UPDATE (id order) → (later) statuses, milestone, employee rows.
 *
 * The advisory lock serialises bulk changes of the same project, so two
 * bulk changes never wait on each other's task rows. Related rows are
 * locked before the selected ones, so a single-task change that holds one
 * of them FOR UPDATE (completing or cancelling a parent, moving a task) is
 * waited for while this transaction holds no task row. After the selected
 * rows are locked, the related set is read again: a parent or predecessor
 * that appeared meanwhile refuses the request as stale (nothing written).
 */
async function lockBulk(
  tx: DbExecutor,
  actor: Actor,
  keys: readonly string[],
  selection: readonly { taskId: string; expectedVersion: number }[],
  registry: Registry,
  related: RelatedRows = { reopening: false, completing: false },
): Promise<Locked> {
  const ids = selection.map((s) => s.taskId);
  const me = await lockActor(tx, actor, registry);
  for (const k of keys) authorize(me, k, registry);
  const viewGrant = authorize(me, "tasks.view", registry);
  const scope = scopeWhere(me, viewGrant, registry);
  const sorted = [...ids].sort();
  const selected = new Set(sorted);

  const seen = await tx
    .select({
      id: task.id,
      projectId: task.projectId,
      parentTaskId: task.parentTaskId,
      statusCategory: task.statusCategory,
    })
    .from(task)
    .where(and(inArray(task.id, sorted), scope));
  if (seen.length !== sorted.length) throw notFound(BULK_NOT_FOUND_MESSAGE);

  const projectIds = [...new Set(seen.map((t) => t.projectId))].sort();
  for (const projectId of projectIds) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`chronexa:task-bulk:${projectId}`}, 0))`,
    );
  }
  const clients = await tx
    .select({ id: project.id, clientId: project.clientId })
    .from(project)
    .where(inArray(project.id, projectIds));
  for (const clientId of [...new Set(clients.map((c) => c.clientId))].sort()) {
    await lockClientShared(tx, clientId);
  }
  const projects = new Map<string, ProjectState>();
  for (const projectId of projectIds) {
    // Re-locks the (already held) client, then the project FOR SHARE;
    // refuses archived and closed projects.
    projects.set(
      projectId,
      await lockProjectForTasks(tx, me, projectId, registry),
    );
  }

  // Related rows first (FOR SHARE, id order; hidden rows included: only
  // locked, never returned).
  const relatedIds = async (
    rows: { parentTaskId: string | null; statusCategory: TaskStatusCategory }[],
  ): Promise<Set<string>> => {
    const out = new Set<string>();
    if (related.reopening) {
      for (const r of rows) {
        if (
          r.parentTaskId &&
          !OPEN_TASK_CATEGORIES.includes(r.statusCategory)
        ) {
          out.add(r.parentTaskId);
        }
      }
    }
    if (related.completing) {
      const preds = await tx
        .select({ id: taskDependency.predecessorTaskId })
        .from(taskDependency)
        .where(inArray(taskDependency.successorTaskId, sorted));
      for (const p of preds) out.add(p.id);
    }
    for (const id of selected) out.delete(id);
    return out;
  };
  const prelocked = await relatedIds(seen);
  // A selected task that is the parent of a selected closed task is locked
  // in this first pass too (FOR UPDATE), whatever the operation: a single
  // reopening of that subtask locks the parent before the subtask
  // (lockTaskForChange sharedFirst), so both transactions start at the
  // parent and one simply waits for the other.
  const selectedParents = new Set(
    seen
      .filter(
        (r) =>
          r.parentTaskId !== null &&
          selected.has(r.parentTaskId) &&
          !OPEN_TASK_CATEGORIES.includes(r.statusCategory),
      )
      .map((r) => r.parentTaskId as string),
  );
  for (const id of [...new Set([...prelocked, ...selectedParents])].sort()) {
    await tx
      .select({ id: task.id })
      .from(task)
      .where(eq(task.id, id))
      .for(selectedParents.has(id) ? "update" : "share");
  }

  const tasks = await tx
    .select(taskColumns)
    .from(task)
    .where(and(inArray(task.id, sorted), scope))
    .orderBy(asc(task.id))
    .for("update");
  if (tasks.length !== sorted.length) throw notFound(BULK_NOT_FOUND_MESSAGE);

  // Every version, under lock, before any write.
  const expected = new Map(selection.map((s) => [s.taskId, s.expectedVersion]));
  const stale = tasks.filter((t) => t.version !== expected.get(t.id));
  if (stale.length > 0) {
    throw conflict(BULK_STALE_MESSAGE, {
      staleTaskCodes: stale.map((t) => t.code),
      refresh: true,
    });
  }
  // The selected rows are locked: no dependency can be added to them now
  // (additions lock both tasks), and parents and statuses are fixed. Any
  // related row not locked above means the state moved: refuse.
  if (related.reopening || related.completing) {
    const now = await relatedIds(tasks);
    if ([...now].some((id) => !prelocked.has(id))) {
      throw conflict(BULK_STALE_MESSAGE, { staleTaskCodes: [], refresh: true });
    }
  }
  return { me, viewGrant, tasks, projects };
}

/** Prefixes a refusal with the task's code, keeping its error code. */
async function forTask<T>(t: TaskRecord, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isAppError(e)) {
      throw new AppError(e.code, `${t.code}: ${e.message}`, {
        ...e.details,
        taskId: t.id,
        taskCode: t.code,
      });
    }
    throw e;
  }
}

export async function bulkChangeStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<BulkResult> {
  authorize(actor, "tasks.change_status", registry);
  const data = parseInput(bulkStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      // The target's category (read without a lock; applyTaskStatusChange
      // locks and checks the status again) decides the related rows.
      const target = await findTaskStatus(tx, data.statusId);
      const l = await lockBulk(
        tx,
        actor,
        ["tasks.change_status"],
        data.tasks,
        registry,
        {
          reopening: target
            ? OPEN_TASK_CATEGORIES.includes(target.category)
            : false,
          completing: target?.category === "completed",
        },
      );
      let changed = 0;
      let unchanged = 0;
      for (const t of l.tasks) {
        if (t.statusId === data.statusId) {
          unchanged++;
          continue;
        }
        await forTask(t, () =>
          applyTaskStatusChange(
            tx,
            { me: l.me, viewGrant: l.viewGrant, registry },
            t,
            l.projects.get(t.projectId)!,
            data.statusId,
            { bulk: true },
          ),
        );
        changed++;
      }
      return { changed, unchanged };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function bulkChangePriority(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<BulkResult> {
  authorize(actor, "tasks.update", registry);
  const data = parseInput(bulkPrioritySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const l = await lockBulk(
        tx,
        actor,
        ["tasks.update"],
        data.tasks,
        registry,
      );
      let changed = 0;
      let unchanged = 0;
      for (const t of l.tasks) {
        if (t.priority === data.priority) {
          unchanged++;
          continue;
        }
        await tx
          .update(task)
          .set({
            priority: data.priority,
            version: t.version + 1,
            updatedBy: l.me.userId,
            updatedAt: new Date(),
          })
          .where(eq(task.id, t.id));
        await writeAudit(tx, {
          actorUserId: l.me.userId,
          actorType: "employee",
          action: "task.updated",
          entityType: "task",
          entityId: t.id,
          before: { priority: t.priority },
          after: { priority: data.priority, bulk: true },
          context: auditContext(l.me),
        });
        changed++;
      }
      return { changed, unchanged };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function bulkChangeMilestone(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<BulkResult> {
  authorize(actor, "tasks.update", registry);
  const data = parseInput(bulkMilestoneSchema, input);
  const milestoneId = data.milestoneId ?? null;
  try {
    return await db.transaction(async (tx) => {
      const l = await lockBulk(
        tx,
        actor,
        ["tasks.update"],
        data.tasks,
        registry,
      );
      if (milestoneId !== null) {
        if (l.projects.size !== 1) throw conflict(BULK_ONE_PROJECT_MESSAGE);
        const [projectId] = [...l.projects.keys()];
        // Step 6: the milestone FOR SHARE; another project's is not found.
        const m = await lockMilestoneShared(tx, projectId, milestoneId);
        if (!m) throw notFound("Milestone not found.");
        if (m.status !== "open") {
          throw conflict(MILESTONE_CLOSED, { field: "milestoneId" });
        }
      }
      let changed = 0;
      let unchanged = 0;
      for (const t of l.tasks) {
        if (t.milestoneId === milestoneId) {
          unchanged++;
          continue;
        }
        await tx
          .update(task)
          .set({
            milestoneId,
            version: t.version + 1,
            updatedBy: l.me.userId,
            updatedAt: new Date(),
          })
          .where(eq(task.id, t.id));
        await writeAudit(tx, {
          actorUserId: l.me.userId,
          actorType: "employee",
          action: "task.updated",
          entityType: "task",
          entityId: t.id,
          before: { milestoneId: t.milestoneId },
          after: { milestoneId, bulk: true },
          context: auditContext(l.me),
        });
        changed++;
      }
      return { changed, unchanged };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function bulkAssign(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<BulkResult> {
  authorize(actor, "tasks.assign", registry);
  const data = parseInput(bulkAssignSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const l = await lockBulk(
        tx,
        actor,
        ["tasks.assign"],
        data.tasks,
        registry,
      );
      // Closed tasks first: friendly refusal before any employee lock.
      for (const t of l.tasks) {
        if (!OPEN_TASK_CATEGORIES.includes(t.statusCategory)) {
          await forTask(t, async () => {
            throw conflict(CLOSED_TASK_ASSIGN_MESSAGE);
          });
        }
      }
      // Step 6: every employee row involved (the project owners and the
      // assignee) FOR SHARE once, in id order, then team rows project by
      // project in id order (lockEligibility re-reads the held rows).
      await lockEmployeesShared(tx, [
        data.userId,
        ...[...l.projects.values()].map((p) => p.ownerUserId),
      ]);
      for (const p of [...l.projects.values()].sort((a, b) =>
        a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      )) {
        const { eligible } = await lockEligibility(tx, p, [data.userId]);
        if (!eligible.has(data.userId)) {
          const first = l.tasks.find((t) => t.projectId === p.id)!;
          await forTask(first, async () => {
            throw conflict(NOT_ON_TEAM_MESSAGE, {
              field: "userId",
              notOnTeam: true,
            });
          });
        }
      }
      const current = await tx
        .select({ taskId: taskAssignment.taskId })
        .from(taskAssignment)
        .where(
          and(
            inArray(
              taskAssignment.taskId,
              l.tasks.map((t) => t.id),
            ),
            eq(taskAssignment.userId, data.userId),
            isNull(taskAssignment.removedAt),
          ),
        );
      const already = new Set(current.map((c) => c.taskId));
      const names = await userNames(tx, [data.userId]);
      let changed = 0;
      let unchanged = 0;
      for (const t of l.tasks) {
        if (already.has(t.id)) {
          unchanged++;
          continue;
        }
        const [row] = await tx
          .insert(taskAssignment)
          .values({
            taskId: t.id,
            projectId: t.projectId,
            userId: data.userId,
            assignedBy: l.me.userId,
          })
          .returning({ id: taskAssignment.id });
        await writeAudit(tx, {
          actorUserId: l.me.userId,
          actorType: "employee",
          action: "task.assigned",
          entityType: "task",
          entityId: t.id,
          after: {
            assignmentId: row.id,
            userId: data.userId,
            employeeName: names.get(data.userId) ?? null,
            bulk: true,
          },
          context: auditContext(l.me),
        });
        changed++;
      }
      return { changed, unchanged };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}
