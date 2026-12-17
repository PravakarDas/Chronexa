// Ownership and assignment consequences of other modules' actions (C3).
// Called inside the Projects and Employees transactions (through
// public-api.ts) by the employee who performed the triggering action: no task
// permission is needed for these consequences, and the Tasks module being
// disabled does not stop them (the database rule applies regardless).
//
//   team removal          → the employee's task assignments in the project
//                           end; their open tasks pass to the project owner
//                           (not when they are the project owner);
//   project owner change  → unless the previous owner is still a current
//                           team member: their open tasks pass to the new
//                           owner and their task assignments there end;
//   employee deactivation → their task assignments in non-archived projects
//                           end; their open tasks pass to each project's
//                           owner; projects they own pass to a required
//                           active replacement first. Archived projects are
//                           never read for writing or changed.
//
// Every transfer is a `task.owner_transferred` audit entry and every ended
// assignment a `task.assignment_ended` entry, each with its reason. The
// database checks the result at commit (no open task of a non-archived
// project with an ineligible owner or assignee).
//
// Lock order (plan, "Database"): the caller has locked the actor, the
// client(s) FOR SHARE and the project(s); these helpers lock the affected
// tasks and task assignments FOR UPDATE in id order (step 4); employee rows
// come last. Writes follow the eligibility-changing write (team removal,
// project owner change, deactivation), so that ending an assignment in a
// completed or cancelled project is the allowed "no longer eligible" case.
import "server-only";
import { and, asc, count, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { AuditContext } from "@/server/core/audit/schema";
import { conflict } from "@/server/core/authz/errors";
import { employee, role } from "../access/schema";
import { client } from "../clients/schema";
import { userNames } from "../projects/repository";
import { project } from "../projects/schema";
import {
  OPEN_TASK_CATEGORIES,
  type OwnershipReason,
  TASK_DB_MESSAGES,
} from "./constants";
import { task, taskAssignment } from "./schema";

/** The open tasks and current task assignments of one employee in one project. */
export interface MemberWork {
  projectId: string;
  userId: string;
  /** Open (open or on-hold) tasks the employee owns. */
  tasks: { id: string; version: number }[];
  /** Current task assignments of the employee (open and closed tasks). */
  assignments: { id: string; taskId: string }[];
}

export interface ConsequenceActor {
  userId: string;
  context: AuditContext;
}

const openCategory = inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]);

/**
 * Step 4 for one project: locks the employee's open tasks and current task
 * assignments FOR UPDATE, in id order.
 */
export async function lockMemberWork(
  tx: DbExecutor,
  projectId: string,
  userId: string,
): Promise<MemberWork> {
  return (
    (await lockWorkIn(tx, [projectId], userId)).get(projectId) ?? {
      projectId,
      userId,
      tasks: [],
      assignments: [],
    }
  );
}

async function lockWorkIn(
  tx: DbExecutor,
  projectIds: readonly string[],
  userId: string,
): Promise<Map<string, MemberWork>> {
  const out = new Map<string, MemberWork>();
  if (projectIds.length === 0) return out;
  const tasks = await tx
    .select({ id: task.id, projectId: task.projectId, version: task.version })
    .from(task)
    .where(
      and(
        inArray(task.projectId, [...projectIds]),
        eq(task.ownerUserId, userId),
        openCategory,
      ),
    )
    .orderBy(asc(task.id))
    .for("update");
  const assignments = await tx
    .select({
      id: taskAssignment.id,
      taskId: taskAssignment.taskId,
      projectId: taskAssignment.projectId,
    })
    .from(taskAssignment)
    .where(
      and(
        inArray(taskAssignment.projectId, [...projectIds]),
        eq(taskAssignment.userId, userId),
        isNull(taskAssignment.removedAt),
      ),
    )
    .orderBy(asc(taskAssignment.id))
    .for("update");
  const get = (projectId: string) => {
    let w = out.get(projectId);
    if (!w) {
      w = { projectId, userId, tasks: [], assignments: [] };
      out.set(projectId, w);
    }
    return w;
  };
  for (const t of tasks)
    get(t.projectId).tasks.push({ id: t.id, version: t.version });
  for (const a of assignments)
    get(a.projectId).assignments.push({ id: a.id, taskId: a.taskId });
  return out;
}

/** Passes open tasks to a new owner (version + 1), one audit entry each. */
export async function transferTasks(
  tx: DbExecutor,
  by: ConsequenceActor,
  work: MemberWork,
  newOwnerUserId: string,
  reason: OwnershipReason,
): Promise<number> {
  if (work.tasks.length === 0 || newOwnerUserId === work.userId) return 0;
  const names = await userNames(tx, [work.userId, newOwnerUserId]);
  const now = new Date();
  for (const t of work.tasks) {
    await tx
      .update(task)
      .set({
        ownerUserId: newOwnerUserId,
        version: t.version + 1,
        updatedBy: by.userId,
        updatedAt: now,
      })
      .where(eq(task.id, t.id));
    await writeAudit(tx, {
      actorUserId: by.userId,
      actorType: "employee",
      action: "task.owner_transferred",
      entityType: "task",
      entityId: t.id,
      before: {
        ownerUserId: work.userId,
        ownerName: names.get(work.userId) ?? null,
      },
      after: {
        ownerUserId: newOwnerUserId,
        ownerName: names.get(newOwnerUserId) ?? null,
        reason,
      },
      context: by.context,
    });
  }
  return work.tasks.length;
}

/** Ends current task assignments (removal recorded), one audit entry each. */
export async function endAssignments(
  tx: DbExecutor,
  by: ConsequenceActor,
  work: MemberWork,
  reason: OwnershipReason,
): Promise<number> {
  if (work.assignments.length === 0) return 0;
  const names = await userNames(tx, [work.userId]);
  const now = new Date();
  await tx
    .update(taskAssignment)
    .set({ removedAt: now, removedBy: by.userId })
    .where(
      and(
        inArray(
          taskAssignment.id,
          work.assignments.map((a) => a.id),
        ),
        isNull(taskAssignment.removedAt),
      ),
    );
  for (const a of work.assignments) {
    await writeAudit(tx, {
      actorUserId: by.userId,
      actorType: "employee",
      action: "task.assignment_ended",
      entityType: "task",
      entityId: a.taskId,
      before: {
        assignmentId: a.id,
        userId: work.userId,
        employeeName: names.get(work.userId) ?? null,
      },
      after: { reason },
      context: by.context,
    });
  }
  return work.assignments.length;
}

/** Whether an employee is active (read inside the caller's transaction). */
async function isActiveEmployee(
  tx: DbExecutor,
  userId: string,
): Promise<boolean> {
  const r = await tx.execute<{ active: boolean }>(
    sql`select exists (select 1 from employee where user_id = ${userId} and status = 'active') as active`,
  );
  return r.rows[0]?.active === true;
}

/**
 * Team removal (Projects): call after locking the project FOR UPDATE and
 * the team assignment row, BEFORE recording the removal (lockMemberWork),
 * then call applyTeamRemoval AFTER it. The project owner's own removal
 * changes nothing (they stay eligible).
 */
export async function applyTeamRemoval(
  tx: DbExecutor,
  by: ConsequenceActor,
  work: MemberWork,
  projectOwnerUserId: string,
): Promise<{ tasksTransferred: number; assignmentsEnded: number }> {
  if (work.userId === projectOwnerUserId) {
    return { tasksTransferred: 0, assignmentsEnded: 0 };
  }
  if (
    work.tasks.length > 0 &&
    !(await isActiveEmployee(tx, projectOwnerUserId))
  ) {
    // Older projects only: open tasks cannot pass to an inactive owner.
    throw conflict(TASK_DB_MESSAGES.projectOwnerInactive);
  }
  const tasksTransferred = await transferTasks(
    tx,
    by,
    work,
    projectOwnerUserId,
    "team_removal",
  );
  const assignmentsEnded = await endAssignments(tx, by, work, "team_removal");
  return { tasksTransferred, assignmentsEnded };
}

/**
 * Project owner change (Projects): before the change, decide whether the
 * previous owner keeps their work (still a current team member, locked by
 * the caller) and lock it otherwise (lockMemberWork); after the change, call
 * applyOwnerChange. Returns nothing to do when they stay on the team.
 */
export async function applyOwnerChange(
  tx: DbExecutor,
  by: ConsequenceActor,
  work: MemberWork | null,
  newOwnerUserId: string,
): Promise<{ tasksTransferred: number; assignmentsEnded: number }> {
  if (!work) return { tasksTransferred: 0, assignmentsEnded: 0 };
  const tasksTransferred = await transferTasks(
    tx,
    by,
    work,
    newOwnerUserId,
    "project_owner_changed",
  );
  const assignmentsEnded = await endAssignments(
    tx,
    by,
    work,
    "project_owner_changed",
  );
  return { tasksTransferred, assignmentsEnded };
}

// ---------------------------------------------------------------- deactivation

export interface DeactivationProject {
  id: string;
  clientId: string;
  ownerUserId: string;
}

export interface DeactivationPlan {
  userId: string;
  /** Non-archived projects the employee owns, locked FOR UPDATE (id order). */
  owned: DeactivationProject[];
  /** Other non-archived projects with their open tasks or assignments (FOR SHARE). */
  others: DeactivationProject[];
  /** Their open tasks and current assignments per project (FOR UPDATE). */
  work: Map<string, MemberWork>;
}

/** Non-archived projects affected by deactivating the employee (no locks). */
async function affectedProjects(
  tx: DbExecutor,
  userId: string,
): Promise<DeactivationProject[]> {
  const hasOpenTask = sql`exists (select 1 from ${task} where ${task.projectId} = ${project.id} and ${task.ownerUserId} = ${userId} and ${task.statusCategory} in ('open', 'on_hold'))`;
  const hasAssignment = sql`exists (select 1 from ${taskAssignment} where ${taskAssignment.projectId} = ${project.id} and ${taskAssignment.userId} = ${userId} and ${taskAssignment.removedAt} is null)`;
  return tx
    .select({
      id: project.id,
      clientId: project.clientId,
      ownerUserId: project.ownerUserId,
    })
    .from(project)
    .where(
      and(
        isNull(project.archivedAt),
        or(eq(project.ownerUserId, userId), hasOpenTask, hasAssignment),
      ),
    )
    .orderBy(asc(project.id));
}

export const DEACTIVATION_RETRY_MESSAGE =
  "Another change happened at the same time. Please try again.";

/**
 * Steps 2–4 of the deactivation lock order (the caller has locked the
 * actor): clients of the affected non-archived projects FOR SHARE (id
 * order), then the projects in id order (those the employee owns FOR UPDATE,
 * the others FOR SHARE), re-read under the lock (a project archived or whose
 * owner changed meanwhile is re-classified or skipped), then the employee's
 * open tasks and current task assignments there FOR UPDATE (id order).
 * Employee rows are locked by the caller afterwards (step 5).
 */
export async function lockDeactivation(
  tx: DbExecutor,
  userId: string,
): Promise<DeactivationPlan> {
  const seen = await affectedProjects(tx, userId);
  const clientIds = [...new Set(seen.map((p) => p.clientId))].sort();
  if (clientIds.length > 0) {
    await tx
      .select({ id: client.id })
      .from(client)
      .where(inArray(client.id, clientIds))
      .orderBy(asc(client.id))
      .for("share");
  }
  const owned: DeactivationProject[] = [];
  const others: DeactivationProject[] = [];
  for (const p of seen) {
    const [locked] = await tx
      .select({
        id: project.id,
        clientId: project.clientId,
        ownerUserId: project.ownerUserId,
        archivedAt: project.archivedAt,
      })
      .from(project)
      .where(eq(project.id, p.id))
      .for(p.ownerUserId === userId ? "update" : "share");
    if (!locked || locked.archivedAt) continue; // archived meanwhile: never touched
    const row = {
      id: locked.id,
      clientId: locked.clientId,
      ownerUserId: locked.ownerUserId,
    };
    if (locked.ownerUserId === userId) {
      // Became theirs while we waited (only FOR SHARE held): retry.
      if (p.ownerUserId !== userId) throw conflict(DEACTIVATION_RETRY_MESSAGE);
      owned.push(row);
    } else {
      others.push(row);
    }
  }
  const work = await lockWorkIn(
    tx,
    [...owned, ...others].map((p) => p.id),
    userId,
  );
  return { userId, owned, others, work };
}

/**
 * Writes the project and task consequences of a deactivation (after every
 * lock, before the employee row is updated): owned projects pass to the
 * replacement (audited as project owner changes), then open tasks pass to
 * each project's (new) owner. Call endDeactivatedAssignments after the
 * employee row is updated.
 */
export async function applyDeactivationOwnership(
  tx: DbExecutor,
  by: ConsequenceActor,
  plan: DeactivationPlan,
  replacementUserId: string | null,
): Promise<{ projectsTransferred: number; tasksTransferred: number }> {
  if (plan.owned.length > 0 && !replacementUserId) {
    throw conflict(TASK_DB_MESSAGES.employeeOwnsProjects);
  }
  const now = new Date();
  if (plan.owned.length > 0 && replacementUserId) {
    const names = await userNames(tx, [plan.userId, replacementUserId]);
    for (const p of plan.owned) {
      await tx
        .update(project)
        .set({
          ownerUserId: replacementUserId,
          version: sql`${project.version} + 1`,
          updatedBy: by.userId,
          updatedAt: now,
        })
        .where(eq(project.id, p.id));
      await writeAudit(tx, {
        actorUserId: by.userId,
        actorType: "employee",
        action: "project.owner_changed",
        entityType: "project",
        entityId: p.id,
        before: {
          ownerUserId: plan.userId,
          ownerName: names.get(plan.userId) ?? null,
        },
        after: {
          ownerUserId: replacementUserId,
          ownerName: names.get(replacementUserId) ?? null,
          reason: "employee_deactivated",
        },
        context: by.context,
      });
    }
  }
  let tasksTransferred = 0;
  for (const p of plan.owned) {
    const w = plan.work.get(p.id);
    if (w && replacementUserId) {
      tasksTransferred += await transferTasks(
        tx,
        by,
        w,
        replacementUserId,
        "employee_deactivated",
      );
    }
  }
  for (const p of plan.others) {
    const w = plan.work.get(p.id);
    if (w) {
      tasksTransferred += await transferTasks(
        tx,
        by,
        w,
        p.ownerUserId,
        "employee_deactivated",
      );
    }
  }
  return { projectsTransferred: plan.owned.length, tasksTransferred };
}

/** Ends the deactivated employee's current task assignments (after the update). */
export async function endDeactivatedAssignments(
  tx: DbExecutor,
  by: ConsequenceActor,
  plan: DeactivationPlan,
): Promise<number> {
  let ended = 0;
  for (const w of plan.work.values()) {
    ended += await endAssignments(tx, by, w, "employee_deactivated");
  }
  return ended;
}

export const REPLACEMENT_INACTIVE_MESSAGE =
  "Choose an active employee as the replacement project owner.";

/**
 * Step 5 of the deactivation lock order: the employee rows last, in id
 * order — the deactivated employee FOR UPDATE, the replacement and the
 * owners receiving open tasks FOR SHARE (a concurrent deactivation of any of
 * them waits). The replacement must be an active employee with an active
 * role (the Projects owner rule); receiving owners must be active.
 */
export async function lockDeactivationEmployees(
  tx: DbExecutor,
  plan: DeactivationPlan,
  replacementUserId: string | null,
): Promise<void> {
  const receiving = receivingOwners(plan);
  const ids = [
    ...new Set([
      plan.userId,
      ...(replacementUserId ? [replacementUserId] : []),
      ...receiving,
    ]),
  ].sort();
  const ok = new Map<string, { active: boolean; roleActive: boolean }>();
  for (const id of ids) {
    const [r] = await tx
      .select({
        status: employee.status,
        roleActive: role.isActive,
        roleArchivedAt: role.archivedAt,
      })
      .from(employee)
      .innerJoin(role, eq(role.id, employee.roleId))
      .where(eq(employee.userId, id))
      .for(id === plan.userId ? "update" : "share", { of: employee });
    ok.set(id, {
      active: r?.status === "active",
      roleActive: !!r?.roleActive && !r.roleArchivedAt,
    });
  }
  if (replacementUserId) {
    const r = ok.get(replacementUserId);
    if (!r?.active || !r.roleActive) {
      throw conflict(REPLACEMENT_INACTIVE_MESSAGE, {
        field: "replacementOwnerUserId",
      });
    }
  }
  for (const o of receiving) {
    if (o !== plan.userId && !ok.get(o)?.active) {
      // Older projects only: open tasks cannot pass to an inactive owner.
      throw conflict(TASK_DB_MESSAGES.projectOwnerInactive);
    }
  }
}

/** Owners of the "other" projects whose open tasks will pass to them. */
export function receivingOwners(plan: DeactivationPlan): string[] {
  return [
    ...new Set(
      plan.others
        .filter((p) => (plan.work.get(p.id)?.tasks.length ?? 0) > 0)
        .map((p) => p.ownerUserId),
    ),
  ];
}

// ---------------------------------------------------------------- counts

/** Counts for the deactivation confirmation (non-archived projects only). */
export async function deactivationCounts(
  tx: DbExecutor,
  userId: string,
): Promise<{
  ownedProjects: number;
  openTasks: number;
  currentAssignments: number;
}> {
  const [owned] = await tx
    .select({ n: count() })
    .from(project)
    .where(and(eq(project.ownerUserId, userId), isNull(project.archivedAt)));
  const [open] = await tx
    .select({ n: count() })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(
      and(
        eq(task.ownerUserId, userId),
        openCategory,
        isNull(project.archivedAt),
      ),
    );
  const [assigned] = await tx
    .select({ n: count() })
    .from(taskAssignment)
    .innerJoin(project, eq(project.id, taskAssignment.projectId))
    .where(
      and(
        eq(taskAssignment.userId, userId),
        isNull(taskAssignment.removedAt),
        isNull(project.archivedAt),
      ),
    );
  return {
    ownedProjects: Number(owned.n),
    openTasks: Number(open.n),
    currentAssignments: Number(assigned.n),
  };
}

/** Non-archived projects owned by an employee whose owner is inactive. */
export function inactiveOwnerCondition() {
  return sql`not exists (select 1 from employee e where e.user_id = ${project.ownerUserId} and e.status = 'active')`;
}
