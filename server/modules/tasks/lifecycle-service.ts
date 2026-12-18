// Task lifecycle (T8): every status change goes through changeTaskStatus
// (the detail page, the Kanban board, bulk changes and future REST/MCP
// adapters). Labels never decide anything; categories do.
//
// Transitions (by status category):
//   open/on_hold → open/on_hold          tasks.change_status
//   open/on_hold → completed             tasks.change_status; no open
//                                        subtask, no open predecessor (D6, D7)
//   open/on_hold → cancelled             tasks.cancel (which requires
//                                        change_status); open subtasks are
//                                        kept or cancelled too, as the user
//                                        explicitly chose (D6)
//   completed/cancelled → open/on_hold   tasks.change_status (reopening);
//                                        the parent must be open, the project
//                                        owner active (C3)
//   completed/cancelled → closed         refused (reopen first)
// The chosen status must be active. Reopening passes ownership to the active
// project owner when the owner is no longer eligible, and ends every current
// assignment of an employee who is no longer eligible (C3, reason
// task_reopened). Completed and cancelled tasks of a project that is
// completed, cancelled or archived are read-only (the project must be
// reopened first).
//
// The database writes the status history (with the due date at the time of
// the change) and enforces every rule above again (migration 0009).
//
// Lock order (repository.ts): actor → client FOR SHARE → project FOR SHARE →
// (reopening a subtask) its parent FOR SHARE → task FOR UPDATE → subtasks
// being cancelled FOR UPDATE (id order) → the task's assignments FOR UPDATE
// → status row FOR SHARE → employee rows FOR SHARE (id order). The parent is
// locked before the task (revised 2026-12-18), as bulk changes do.
import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import type { AuditContext } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { type Grant, authorize, grantOf } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import {
  issueConfirmationToken,
  stateFingerprint,
  verifyConfirmationToken,
} from "@/server/core/confirmation-token";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { userNames } from "../projects/repository";
import {
  MAX_TASK_DEPTH,
  OPEN_TASK_CATEGORIES,
  TASK_DB_MESSAGES,
} from "./constants";
import { TASK_GUARD_MESSAGES } from "./errors";
import {
  type ProjectState,
  type TaskRecord,
  findTaskInScope,
  findTaskStatus,
  lockEligibility,
  lockTaskForChange,
  rethrowTaskError,
} from "./repository";
import {
  type TaskStatusCategory,
  milestone,
  task,
  taskAssignment,
  taskDependency,
  taskStatus,
} from "./schema";
import { changeTaskStatusSchema, taskIdSchema } from "./validation";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const SAME_STATUS_MESSAGE = "The task already has this status.";
export const INACTIVE_STATUS_MESSAGE =
  "This status is inactive and cannot be chosen.";
export const UNKNOWN_STATUS_MESSAGE = "Choose a status from the list.";
export const CLOSED_TO_CLOSED_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.closedToClosed];
export const OPEN_SUBTASKS_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.openSubtasks];
export const OPEN_PREDECESSORS_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.openPredecessors];
export const PARENT_CLOSED_MESSAGE =
  TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.parentClosed];
export const SUBTASK_CHOICE_MESSAGE =
  "This task has open subtasks. Choose whether to cancel them too.";
export const HIDDEN_SUBTASKS_MESSAGE =
  "Some open subtasks of this task are not visible to you, so they cannot be cancelled with it. Keep them open, or ask someone who can see every subtask.";
export const SUBTASK_COUNT_CHANGED_MESSAGE =
  "The number of open subtasks changed. Review it and confirm again.";
export const PROJECT_COMPLETE_OPEN_WORK_MESSAGE =
  "This project still has open or on-hold tasks or open milestones. Complete or cancel them first.";
export const PROJECT_CANCEL_CONFIRM_MESSAGE =
  "This project has open tasks or milestones. Confirm that they are cancelled together with the project.";
export const PROJECT_CANCEL_COUNT_CHANGED_MESSAGE =
  "The number of open tasks or milestones changed. Review the new counts and confirm again.";
/** Cancellation confirmation for actors who may not see every affected record. */
export const PROJECT_CANCEL_GENERIC_MESSAGE =
  "This project contains unfinished work. Cancelling the project will also cancel its unfinished tasks and milestones. Do you want to continue?";
/** A generic confirmation that no longer matches the project (changed, expired or altered). */
export const PROJECT_CANCEL_STALE_MESSAGE =
  "The project's unfinished work changed or the confirmation expired. Review and confirm again.";
/** Completion refused, for actors who may not see every unfinished record. */
export const PROJECT_COMPLETE_GENERIC_MESSAGE =
  "This project still has unfinished tasks or milestones. They must be completed or cancelled before the project can be completed.";

export function isOpenTaskCategory(c: TaskStatusCategory): boolean {
  return OPEN_TASK_CATEGORIES.includes(c);
}

export type TaskStatusRow = NonNullable<
  Awaited<ReturnType<typeof findTaskStatus>>
>;

/** Open (open or on-hold) descendants of a task, at any depth. */
export async function openDescendantIds(
  tx: DbExecutor,
  taskId: string,
): Promise<string[]> {
  const r = await tx.execute<{ id: string }>(sql`
    with recursive down(id, depth) as (
      select ${task.id}, 0 from ${task} where ${task.parentTaskId} = ${taskId}
      union all
      select t.id, down.depth + 1
        from ${task} t join down on t.parent_task_id = down.id
       where down.depth <= ${MAX_TASK_DEPTH + 1}
    )
    select d.id from down d join ${task} t on t.id = d.id
     where t.status_category in ('open', 'on_hold')
     order by d.id`);
  return r.rows.map((x) => x.id);
}

/**
 * Completion blockers of a task (D6, D7): every open or on-hold descendant
 * at any depth (a cancelled subtask may keep open subtasks of its own), and
 * every open or on-hold predecessor. The ids include tasks the actor cannot
 * see: they block completion all the same, but only `visibleCount` and a
 * yes/no flag are ever reported (never a hidden count or id).
 */
export async function completionBlockers(
  tx: DbExecutor,
  taskId: string,
): Promise<{ openSubtaskIds: string[]; openPredecessors: number }> {
  const openSubtaskIds = await openDescendantIds(tx, taskId);
  const [pre] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(taskDependency)
    .innerJoin(task, eq(task.id, taskDependency.predecessorTaskId))
    .where(
      and(
        eq(taskDependency.successorTaskId, taskId),
        inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
      ),
    );
  return { openSubtaskIds, openPredecessors: Number(pre?.n ?? 0) };
}

/**
 * How many of `ids` the actor can see (tasks.view scope, project scope
 * included), and whether any of them is hidden. Only these two facts leave
 * the service.
 */
export async function visibleTaskCount(
  tx: DbExecutor,
  actor: Actor,
  ids: string[],
  registry: Registry,
): Promise<{ visible: number; hidden: boolean }> {
  if (ids.length === 0) return { visible: 0, hidden: false };
  const grant = grantOf(actor, "tasks.view", registry);
  if (!grant) return { visible: 0, hidden: true };
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(task)
    .where(and(inArray(task.id, ids), scopeWhere(actor, grant, registry)));
  const visible = Number(r?.n ?? 0);
  return { visible, hidden: visible < ids.length };
}

function statusRef(s: { id: string; label: string; category: string }) {
  return { statusId: s.id, statusLabel: s.label, statusCategory: s.category };
}

/** Columns that keep the completion / cancellation facts consistent. */
function closingColumns(
  to: TaskStatusCategory,
  userId: string,
  now: Date,
): Partial<typeof task.$inferInsert> {
  return {
    completedAt: to === "completed" ? now : null,
    completedBy: to === "completed" ? userId : null,
    cancelledAt: to === "cancelled" ? now : null,
    cancelledBy: to === "cancelled" ? userId : null,
  };
}

export interface StatusChangeContext {
  me: Actor;
  viewGrant: Grant;
  registry: Registry;
}

export interface StatusChangeOptions {
  /** Cancelling with open subtasks: keep them, or cancel them too. */
  subtasks?: "keep" | "cancel";
  /** The open-subtask count the user confirmed. */
  confirmedOpenSubtasks?: number;
  /** Bulk changes never cascade: open subtasks are refused instead. */
  bulk?: boolean;
}

export interface StatusChangeResult {
  version: number;
  action: string;
  /** Subtasks cancelled with the task. */
  cancelledSubtasks: number;
  /** Ownership passed to the project owner on reopening. */
  ownerTransferred: boolean;
  /** Assignments ended on reopening (no longer eligible). */
  assignmentsEnded: number;
}

/**
 * The status change itself, inside the caller's transaction, after the
 * caller has locked the task (FOR UPDATE) through lockTaskForChange (actor,
 * client, project). Checks every rule with friendly messages; the database
 * checks them again. Shared by changeTaskStatus and the bulk change (T14).
 */
export async function applyTaskStatusChange(
  tx: Tx,
  ctx: StatusChangeContext,
  target: TaskRecord,
  p: ProjectState,
  statusId: string,
  opts: StatusChangeOptions = {},
): Promise<StatusChangeResult> {
  const { me, registry } = ctx;
  if (statusId === target.statusId) throw conflict(SAME_STATUS_MESSAGE);
  const from = target.statusCategory;
  const reopening = !isOpenTaskCategory(from);

  // Step 5 (related tasks) before step 6 (status and employee rows).
  const preview = await findTaskStatus(tx, statusId);
  if (!preview) throw conflict(UNKNOWN_STATUS_MESSAGE, { field: "statusId" });
  const to = preview.category;
  if (!isOpenTaskCategory(from) && !isOpenTaskCategory(to)) {
    throw conflict(CLOSED_TO_CLOSED_MESSAGE);
  }
  if (to === "cancelled") authorize(me, "tasks.cancel", registry);

  let cascade: string[] = [];
  if (to === "completed") {
    const b = await completionBlockers(tx, target.id);
    if (b.openSubtaskIds.length > 0) {
      const seen = await visibleTaskCount(tx, me, b.openSubtaskIds, registry);
      throw conflict(OPEN_SUBTASKS_MESSAGE, {
        openSubtasks: seen.visible,
        hiddenOpenSubtasks: seen.hidden,
      });
    }
    if (b.openPredecessors > 0) {
      throw conflict(OPEN_PREDECESSORS_MESSAGE, {
        openPredecessors: b.openPredecessors,
      });
    }
  } else if (to === "cancelled") {
    const open = await openDescendantIds(tx, target.id);
    if (open.length > 0) {
      // Only the visible count and a hidden flag are reported.
      const seen = await visibleTaskCount(tx, me, open, registry);
      const facts = {
        openSubtasks: seen.visible,
        hiddenOpenSubtasks: seen.hidden,
      };
      if (opts.bulk) {
        throw conflict(
          `${target.code} has open subtasks. Cancel it on its own page to choose what happens to them.`,
          { taskId: target.id, ...facts },
        );
      }
      if (opts.subtasks === undefined) {
        throw conflict(SUBTASK_CHOICE_MESSAGE, { ...facts, needsChoice: true });
      }
      if (opts.subtasks === "cancel") {
        // Nobody cancels tasks they cannot see: keep them, or ask someone
        // who sees every subtask.
        if (seen.hidden) {
          throw conflict(HIDDEN_SUBTASKS_MESSAGE, {
            ...facts,
            needsChoice: true,
          });
        }
        if (opts.confirmedOpenSubtasks !== open.length) {
          throw conflict(SUBTASK_COUNT_CHANGED_MESSAGE, {
            ...facts,
            needsChoice: true,
          });
        }
        // Lock them (id order) before reading them again under the lock.
        const locked = await tx
          .select({ id: task.id, statusCategory: task.statusCategory })
          .from(task)
          .where(inArray(task.id, open))
          .orderBy(asc(task.id))
          .for("update");
        cascade = locked
          .filter((r) => isOpenTaskCategory(r.statusCategory))
          .map((r) => r.id);
        if (cascade.length !== open.length) {
          throw conflict(SUBTASK_COUNT_CHANGED_MESSAGE, {
            openSubtasks: cascade.length,
            hiddenOpenSubtasks: false,
            needsChoice: true,
          });
        }
      }
    }
  }

  // Reopening: parent open, assignments of the task locked (FOR UPDATE).
  let assignments: { id: string; userId: string }[] = [];
  if (reopening) {
    if (target.parentTaskId) {
      const [parent] = await tx
        .select({ statusCategory: task.statusCategory })
        .from(task)
        .where(eq(task.id, target.parentTaskId))
        .for("share");
      if (parent && !isOpenTaskCategory(parent.statusCategory)) {
        throw conflict(PARENT_CLOSED_MESSAGE);
      }
    }
    assignments = await tx
      .select({ id: taskAssignment.id, userId: taskAssignment.userId })
      .from(taskAssignment)
      .where(
        and(
          eq(taskAssignment.taskId, target.id),
          isNull(taskAssignment.removedAt),
        ),
      )
      .orderBy(asc(taskAssignment.id))
      .for("update");
  }

  // Step 6: the status row FOR SHARE (a concurrent deactivation waits).
  const status = await findTaskStatus(tx, statusId, true);
  if (!status) throw conflict(UNKNOWN_STATUS_MESSAGE, { field: "statusId" });
  if (!status.isActive) {
    throw conflict(INACTIVE_STATUS_MESSAGE, { field: "statusId" });
  }
  const fromStatus = await findTaskStatus(tx, target.statusId);

  // Step 6: employees (C3 on reopening).
  let newOwner: string | null = null;
  let ended: { id: string; userId: string }[] = [];
  if (reopening) {
    const { ownerActive, eligible } = await lockEligibility(tx, p, [
      target.ownerUserId,
      ...assignments.map((a) => a.userId),
    ]);
    if (!ownerActive) throw conflict(TASK_DB_MESSAGES.projectOwnerInactive);
    if (!eligible.has(target.ownerUserId)) newOwner = p.ownerUserId;
    ended = assignments.filter((a) => !eligible.has(a.userId));
  }

  const now = new Date();
  const version = target.version + 1;
  await tx
    .update(task)
    .set({
      statusId: status.id,
      statusCategory: status.category,
      ...closingColumns(status.category, me.userId, now),
      ...(newOwner ? { ownerUserId: newOwner } : {}),
      version,
      updatedBy: me.userId,
      updatedAt: now,
    })
    .where(eq(task.id, target.id));

  const action =
    status.category === "completed"
      ? "task.completed"
      : status.category === "cancelled"
        ? "task.cancelled"
        : reopening
          ? "task.reopened"
          : "task.status_changed";
  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action,
    entityType: "task",
    entityId: target.id,
    before: fromStatus
      ? statusRef(fromStatus)
      : { statusId: target.statusId, statusCategory: from },
    after: {
      ...statusRef(status),
      ...(cascade.length ? { cancelledSubtasks: cascade.length } : {}),
    },
    context: auditContext(me),
  });

  if (newOwner || ended.length) {
    const names = await userNames(tx, [
      target.ownerUserId,
      ...(newOwner ? [newOwner] : []),
      ...ended.map((a) => a.userId),
    ]);
    if (newOwner) {
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.owner_transferred",
        entityType: "task",
        entityId: target.id,
        before: {
          ownerUserId: target.ownerUserId,
          ownerName: names.get(target.ownerUserId) ?? null,
        },
        after: {
          ownerUserId: newOwner,
          ownerName: names.get(newOwner) ?? null,
          reason: "task_reopened",
        },
        context: auditContext(me),
      });
    }
    if (ended.length) {
      await tx
        .update(taskAssignment)
        .set({ removedAt: now, removedBy: me.userId })
        .where(
          inArray(
            taskAssignment.id,
            ended.map((a) => a.id),
          ),
        );
      for (const a of ended) {
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "task.assignment_ended",
          entityType: "task",
          entityId: target.id,
          before: {
            assignmentId: a.id,
            userId: a.userId,
            employeeName: names.get(a.userId) ?? null,
          },
          after: { reason: "task_reopened" },
          context: auditContext(me),
        });
      }
    }
  }

  // Open subtasks cancelled with the task (explicit choice), deepest last is
  // not needed: cancelling never depends on subtasks.
  for (const id of cascade) {
    await cancelLockedTask(tx, me.userId, auditContext(me), id, status, now, {
      cause: "parent_cancelled",
      parentTaskId: target.id,
    });
  }

  return {
    version,
    action,
    cancelledSubtasks: cascade.length,
    ownerTransferred: newOwner !== null,
    assignmentsEnded: ended.length,
  };
}

/**
 * Cancels one open task that the caller has locked FOR UPDATE (cascades:
 * parent cancellation, project cancellation). One audit entry with its
 * cause; the database writes the status history.
 */
async function cancelLockedTask(
  tx: Tx,
  actorUserId: string,
  context: AuditContext,
  taskId: string,
  status: { id: string; label: string; category: TaskStatusCategory },
  now: Date,
  cause: Record<string, unknown>,
): Promise<void> {
  const [row] = await tx
    .select({
      id: task.id,
      version: task.version,
      statusId: task.statusId,
      statusCategory: task.statusCategory,
      statusLabel: taskStatus.label,
    })
    .from(task)
    .innerJoin(taskStatus, eq(taskStatus.id, task.statusId))
    .where(eq(task.id, taskId));
  if (!row || !isOpenTaskCategory(row.statusCategory)) return;
  await tx
    .update(task)
    .set({
      statusId: status.id,
      statusCategory: status.category,
      ...closingColumns("cancelled", actorUserId, now),
      version: row.version + 1,
      updatedBy: actorUserId,
      updatedAt: now,
    })
    .where(eq(task.id, taskId));
  await writeAudit(tx, {
    actorUserId,
    actorType: "employee",
    action: "task.cancelled",
    entityType: "task",
    entityId: taskId,
    before: {
      statusId: row.statusId,
      statusLabel: row.statusLabel,
      statusCategory: row.statusCategory,
    },
    after: { ...statusRef(status), ...cause },
    context,
  });
}

// ---------------------------------------------------------------- service

/** Changes a task's status: completes, cancels, reopens or moves it. */
export async function changeTaskStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<StatusChangeResult> {
  authorize(actor, "tasks.change_status", registry);
  const data = parseInput(changeTaskStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const {
        me,
        viewGrant,
        target,
        project: p,
      } = await lockTaskForChange(
        tx,
        actor,
        ["tasks.change_status"],
        data.taskId,
        registry,
        {
          expectedVersion: data.expectedVersion,
          // Reopening locks the parent FOR SHARE: take it before the task
          // (the "related rows first" rule shared with bulk changes), so a
          // bulk change selecting both never holds one while waiting for
          // the other.
          sharedFirst: (seen) =>
            seen.parentTaskId && !isOpenTaskCategory(seen.statusCategory)
              ? [seen.parentTaskId]
              : [],
        },
      );
      return applyTaskStatusChange(
        tx,
        { me, viewGrant, registry },
        target,
        p,
        data.statusId,
        {
          subtasks: data.subtasks,
          confirmedOpenSubtasks: data.confirmedOpenSubtasks,
        },
      );
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

// ---------------------------------------------------------------- history

export interface TaskStatusHistoryEntry {
  id: string;
  changedAt: Date;
  changedByName: string | null;
  fromLabel: string | null;
  fromCategory: TaskStatusCategory | null;
  toLabel: string;
  toCategory: TaskStatusCategory;
  /** The task's due date when the change happened. */
  dueDate: string | null;
}

/**
 * Status history of a task the actor can see (tasks.view), newest first,
 * with the due date snapshot of each change (C7: missed deadlines, rework).
 */
export async function taskStatusHistory(
  actor: Actor,
  taskId: string,
  registry: Registry = appRegistry,
): Promise<TaskStatusHistoryEntry[]> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(taskIdSchema, taskId);
  const t = await findTaskInScope(db, actor, viewGrant, id, registry);
  if (!t) throw notFound("Task not found.");
  const r = await db.execute<{
    id: string;
    changed_at: Date;
    changed_by_name: string | null;
    from_label: string | null;
    from_category: TaskStatusCategory | null;
    to_label: string;
    to_category: TaskStatusCategory;
    due_date: string | null;
  }>(sql`
    select h.id, h.changed_at, u.name as changed_by_name,
           fs.label as from_label, h.from_category,
           ts.label as to_label, h.to_category, h.due_date::text as due_date
      from task_status_change h
      left join "user" u on u.id = h.changed_by
      left join task_status fs on fs.id = h.from_status_id
      join task_status ts on ts.id = h.to_status_id
     where h.task_id = ${t.id}
     order by h.changed_at desc, h.id desc
     limit 200`);
  return r.rows.map((x) => ({
    id: x.id,
    changedAt: new Date(x.changed_at),
    changedByName: x.changed_by_name,
    fromLabel: x.from_label,
    fromCategory: x.from_category,
    toLabel: x.to_label,
    toCategory: x.to_category,
    dueDate: x.due_date,
  }));
}

// ---------------------------------------------------------------- projects (C5, D8)
//
// Privacy (approved 2026-12-18): project managers complete and cancel
// projects with the Projects permissions only (no task permission, Tasks
// may even be disabled), but learn exact numbers of unfinished tasks and
// milestones only when they can see every one of them: tasks.view (Tasks
// enabled) whose scope covers every open task of the project (milestones of
// a visible project are visible to every tasks.view holder). Everyone else
// gets a generic message and, for cancellation, an opaque confirmation
// token (server/core/confirmation-token.ts) bound to the actor, the
// project, its version, the target status and the exact set of affected
// records, checked again under the locks of the cancellation itself.

/** Open (open or on-hold) tasks and open milestones of a project. */
export async function projectOpenWork(
  tx: DbExecutor,
  projectId: string,
): Promise<{ openTasks: number; openMilestones: number }> {
  const [t] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(task)
    .where(
      and(
        eq(task.projectId, projectId),
        inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
      ),
    );
  const [m] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(milestone)
    .where(
      and(eq(milestone.projectId, projectId), eq(milestone.status, "open")),
    );
  return { openTasks: Number(t?.n ?? 0), openMilestones: Number(m?.n ?? 0) };
}

/** Who is asking, for deciding what may be disclosed. */
export interface ProjectWorkViewer {
  actor: Actor;
  registry: Registry;
}

/**
 * Whether the viewer may see every one of these open tasks (and so the
 * project's milestones): tasks.view, Tasks enabled, every id in scope.
 */
async function seesAllOpenWork(
  tx: DbExecutor,
  viewer: ProjectWorkViewer,
  openTaskIds: string[],
): Promise<boolean> {
  const grant = grantOf(viewer.actor, "tasks.view", viewer.registry);
  if (!grant) return false;
  if (openTaskIds.length === 0) return true;
  const seen = await visibleTaskCount(
    tx,
    viewer.actor,
    openTaskIds,
    viewer.registry,
  );
  return !seen.hidden;
}

/**
 * Project completion (D8): refused while open or on-hold tasks or open
 * milestones remain, whoever asks and whatever their task scope or the
 * Tasks module state. The caller holds the project FOR UPDATE. Exact
 * counts only for viewers who can see all of that work.
 */
export async function assertProjectCompletable(
  tx: DbExecutor,
  projectId: string,
  viewer: ProjectWorkViewer,
): Promise<void> {
  const work = await projectOpenWork(tx, projectId);
  if (work.openTasks === 0 && work.openMilestones === 0) return;
  const openTaskIds =
    work.openTasks === 0
      ? []
      : (
          await tx
            .select({ id: task.id })
            .from(task)
            .where(
              and(
                eq(task.projectId, projectId),
                inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
              ),
            )
        ).map((r) => r.id);
  if (await seesAllOpenWork(tx, viewer, openTaskIds)) {
    throw conflict(PROJECT_COMPLETE_OPEN_WORK_MESSAGE, work);
  }
  throw conflict(PROJECT_COMPLETE_GENERIC_MESSAGE, { unfinishedWork: true });
}

/** What the user confirmed for a project cancellation. */
export interface ProjectCancelConfirmation {
  /** Exact counts (only accepted from viewers who see all the work). */
  openTasks?: number;
  openMilestones?: number;
  /** Opaque token from the previous refusal (any viewer). */
  token?: string;
}

/**
 * Project cancellation cascade (C5), inside the Projects transaction that
 * holds the project FOR UPDATE. When open tasks or open milestones remain,
 * the request must carry a confirmation of exactly the current state:
 * either a valid confirmation token, or (viewers who see all the work) the
 * exact counts. Otherwise nothing changes: CONFLICT with a fresh token, and
 * the counts only for viewers who see all the work. Confirmed: every open
 * task gets the active cancelled-category status with the lowest sort order
 * and every open milestone is cancelled, each with an audit entry (cause
 * project_cancelled). Completed and cancelled records are never changed.
 * Needs only projects.cancel (checked by the caller), never a task
 * permission.
 */
export async function cancelProjectOpenWork(
  tx: Tx,
  by: { userId: string; context: AuditContext },
  project: { id: string; version: number; targetStatusId: string },
  viewer: ProjectWorkViewer,
  confirmed: ProjectCancelConfirmation,
): Promise<{ cancelledTasks: number; cancelledMilestones: number }> {
  const projectId = project.id;
  // Tasks, then milestones, FOR UPDATE in id order (step 4 of the order).
  const tasks = await tx
    .select({ id: task.id })
    .from(task)
    .where(
      and(
        eq(task.projectId, projectId),
        inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
      ),
    )
    .orderBy(asc(task.id))
    .for("update");
  const milestones = await tx
    .select({
      id: milestone.id,
      version: milestone.version,
      status: milestone.status,
    })
    .from(milestone)
    .where(
      and(eq(milestone.projectId, projectId), eq(milestone.status, "open")),
    )
    .orderBy(asc(milestone.id))
    .for("update");
  const counts = {
    openTasks: tasks.length,
    openMilestones: milestones.length,
  };
  if (counts.openTasks === 0 && counts.openMilestones === 0) {
    return { cancelledTasks: 0, cancelledMilestones: 0 };
  }

  // Everything the confirmation is bound to, read under the locks above.
  const binding = {
    purpose: "project.cancel",
    actorUserId: viewer.actor.userId,
    subjectId: projectId,
    subjectVersion: project.version,
    extra: [project.targetStatusId],
    fingerprint: stateFingerprint([
      ...tasks.map((t) => `task:${t.id}`),
      ...milestones.map((m) => `milestone:${m.id}`),
    ]),
  };
  const disclose = await seesAllOpenWork(
    tx,
    viewer,
    tasks.map((t) => t.id),
  );
  const tokenOk =
    confirmed.token !== undefined &&
    verifyConfirmationToken(confirmed.token, binding);
  const countsGiven =
    confirmed.openTasks !== undefined || confirmed.openMilestones !== undefined;
  // Counts are a confirmation only for viewers who could have seen them.
  const countsOk =
    disclose &&
    countsGiven &&
    (confirmed.openTasks ?? 0) === counts.openTasks &&
    (confirmed.openMilestones ?? 0) === counts.openMilestones;

  if (!tokenOk && !countsOk) {
    const confirmationToken = issueConfirmationToken(binding);
    const nothingConfirmed = confirmed.token === undefined && !countsGiven;
    if (disclose) {
      throw conflict(
        nothingConfirmed
          ? PROJECT_CANCEL_CONFIRM_MESSAGE
          : PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
        { ...counts, needsConfirmation: true, confirmationToken },
      );
    }
    // Same answer whatever was sent (nothing, counts, a stale or altered
    // token): no count, no id, no hint of what changed.
    throw conflict(
      nothingConfirmed
        ? PROJECT_CANCEL_GENERIC_MESSAGE
        : PROJECT_CANCEL_STALE_MESSAGE,
      { needsConfirmation: true, unfinishedWork: true, confirmationToken },
    );
  }
  const now = new Date();
  if (tasks.length) {
    const [status] = await tx
      .select({
        id: taskStatus.id,
        label: taskStatus.label,
        category: taskStatus.category,
      })
      .from(taskStatus)
      .where(
        and(
          eq(taskStatus.category, "cancelled"),
          eq(taskStatus.isActive, true),
        ),
      )
      .orderBy(asc(taskStatus.sortOrder), asc(taskStatus.id))
      .limit(1)
      .for("share");
    if (!status)
      throw conflict("No active cancelled task status is configured.");
    for (const t of tasks) {
      await cancelLockedTask(tx, by.userId, by.context, t.id, status, now, {
        cause: "project_cancelled",
      });
    }
  }
  for (const m of milestones) {
    await tx
      .update(milestone)
      .set({
        status: "cancelled",
        cancelledAt: now,
        cancelledBy: by.userId,
        version: m.version + 1,
        updatedBy: by.userId,
        updatedAt: now,
      })
      .where(eq(milestone.id, m.id));
    await writeAudit(tx, {
      actorUserId: by.userId,
      actorType: "employee",
      action: "milestone.cancelled",
      entityType: "milestone",
      entityId: m.id,
      before: { status: "open" },
      after: { status: "cancelled", cause: "project_cancelled" },
      context: by.context,
    });
  }
  return {
    cancelledTasks: tasks.length,
    cancelledMilestones: milestones.length,
  };
}
