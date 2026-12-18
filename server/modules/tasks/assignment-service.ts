// Task assignees (T7, D3, C3). An assignment is a period: adding creates a
// row, removing records removed_at/by once; re-adding creates a new period.
// Nothing is deleted. Assignees grant no permission: they widen what
// Assigned-scope permissions cover.
//
// Rules (service and database, migration 0009):
// - tasks.assign, on a task the actor can see (out-of-scope = NOT_FOUND), in
//   a visible, open, non-archived project;
// - an assignee must be eligible: an active employee who is the project
//   owner or a current team member. "Also add to the project team" for
//   someone who is not on it also needs projects.manage_assignments, and only
//   active employees with an active role can join a team (Projects rule);
// - new assignees only on open (open or on-hold) tasks; removing an
//   assignee is allowed on any task of a writable project.
// Every change is audited on the task (`task.assigned`, `task.unassigned`);
// a team addition is also audited on the project (`project.assignment_added`).
//
// Lock order (repository.ts): actor → client FOR SHARE → project FOR SHARE
// → task FOR UPDATE → employee rows, then the team assignment, FOR SHARE.
// The task assignment guard locks the same rows, so a concurrent team
// removal or deactivation waits for this transaction or is seen.
import "server-only";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { conflict, forbidden, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee, role } from "../access/schema";
import { lockActiveEmployees, userNames } from "../projects/repository";
import { project, projectAssignment } from "../projects/schema";
import { OPEN_TASK_CATEGORIES, TASK_DB_MESSAGES } from "./constants";
import { TASK_GUARD_MESSAGES } from "./errors";
import {
  findTaskInScope,
  lockEligibility,
  lockTaskForChange,
  rethrowTaskError,
} from "./repository";
import { taskAssignment } from "./schema";
import {
  assignTaskSchema,
  taskIdSchema,
  unassignTaskSchema,
} from "./validation";

const KEY = "tasks.assign";

export const CLOSED_TASK_ASSIGN_MESSAGE =
  "Completed and cancelled tasks cannot get new assignees. Reopen the task first.";
export const NOT_ON_TEAM_MESSAGE =
  "This employee is not on the project team. Add them to the team to assign them.";
export const ADD_TO_TEAM_NEEDS_PERMISSION_MESSAGE =
  "Adding someone to the project team needs permission to manage project assignments.";

export async function assignTask(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ assignmentId: string; addedToTeam: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(assignTaskSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const {
        me,
        target,
        project: p,
      } = await lockTaskForChange(tx, actor, [KEY], data.taskId, registry);
      if (!OPEN_TASK_CATEGORIES.includes(target.statusCategory)) {
        throw conflict(CLOSED_TASK_ASSIGN_MESSAGE);
      }
      const { eligible } = await lockEligibility(tx, p, [data.userId]);
      let addedToTeam = false;
      if (!eligible.has(data.userId)) {
        // Active (with an active role) but not on the team?
        const active = await lockActiveEmployees(tx, [data.userId]);
        if (!active.has(data.userId)) {
          throw conflict(
            TASK_GUARD_MESSAGES[TASK_DB_MESSAGES.assigneeNotEligible],
            { field: "userId" },
          );
        }
        if (!data.addToTeam) {
          throw conflict(NOT_ON_TEAM_MESSAGE, {
            field: "userId",
            notOnTeam: true,
            canAddToTeam: can(me, "projects.manage_assignments", registry),
          });
        }
        if (!can(me, "projects.manage_assignments", registry)) {
          throw forbidden(ADD_TO_TEAM_NEEDS_PERMISSION_MESSAGE, {
            field: "addToTeam",
          });
        }
        const [team] = await tx
          .insert(projectAssignment)
          .values({
            projectId: p.id,
            userId: data.userId,
            assignedBy: me.userId,
          })
          .returning({ id: projectAssignment.id });
        const names = await userNames(tx, [data.userId]);
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "project.assignment_added",
          entityType: "project",
          entityId: p.id,
          after: {
            assignmentId: team.id,
            userId: data.userId,
            employeeName: names.get(data.userId) ?? null,
            via: "task_assignment",
          },
          context: auditContext(me),
        });
        addedToTeam = true;
      }
      const [current] = await tx
        .select({ id: taskAssignment.id })
        .from(taskAssignment)
        .where(
          and(
            eq(taskAssignment.taskId, target.id),
            eq(taskAssignment.userId, data.userId),
            isNull(taskAssignment.removedAt),
          ),
        );
      if (current) {
        throw conflict("This employee is already assigned to the task.");
      }
      const [row] = await tx
        .insert(taskAssignment)
        .values({
          taskId: target.id,
          projectId: p.id,
          userId: data.userId,
          assignedBy: me.userId,
        })
        .returning({ id: taskAssignment.id });
      const names = await userNames(tx, [data.userId]);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.assigned",
        entityType: "task",
        entityId: target.id,
        after: {
          assignmentId: row.id,
          userId: data.userId,
          employeeName: names.get(data.userId) ?? null,
          ...(addedToTeam ? { addedToTeam: true } : {}),
        },
        context: auditContext(me),
      });
      return { assignmentId: row.id, addedToTeam };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function unassignTask(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ removed: true }> {
  authorize(actor, KEY, registry);
  const data = parseInput(unassignTaskSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockTaskForChange(
        tx,
        actor,
        [KEY],
        data.taskId,
        registry,
      );
      const [a] = await tx
        .select({
          id: taskAssignment.id,
          userId: taskAssignment.userId,
          removedAt: taskAssignment.removedAt,
        })
        .from(taskAssignment)
        .where(
          and(
            eq(taskAssignment.id, data.assignmentId),
            eq(taskAssignment.taskId, target.id),
          ),
        )
        .for("update");
      if (!a) throw notFound("Assignment not found.");
      if (a.removedAt) throw conflict("This assignment was already removed.");
      await tx
        .update(taskAssignment)
        .set({ removedAt: new Date(), removedBy: me.userId })
        .where(eq(taskAssignment.id, a.id));
      const names = await userNames(tx, [a.userId]);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task.unassigned",
        entityType: "task",
        entityId: target.id,
        before: {
          assignmentId: a.id,
          userId: a.userId,
          employeeName: names.get(a.userId) ?? null,
        },
        context: auditContext(me),
      });
      return { removed: true as const };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export interface AssigneeOption {
  value: string;
  label: string;
  /** Not on the project team: assigning also adds them (projects.manage_assignments). */
  notOnTeam: boolean;
}

/**
 * People who can be assigned to (or own) a task the actor can see: the
 * project owner and current team members who are active (id and name
 * only). With projects.manage_assignments, other active employees (active
 * role) are listed too, marked notOnTeam.
 */
export async function taskAssigneeOptions(
  actor: Actor,
  taskId: string,
  registry: Registry = appRegistry,
): Promise<AssigneeOption[]> {
  authorize(actor, KEY, registry);
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(taskIdSchema, taskId);
  const t = await findTaskInScope(db, actor, viewGrant, id, registry);
  if (!t) throw notFound("Task not found.");
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      roleActive: role.isActive,
      roleArchivedAt: role.archivedAt,
      isOwner: sql<boolean>`${project.ownerUserId} = ${employee.userId}`,
    })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .innerJoin(role, eq(role.id, employee.roleId))
    .innerJoin(project, eq(project.id, t.projectId))
    .where(eq(employee.status, "active"))
    .orderBy(asc(user.name));
  const team = new Set(
    (
      await db
        .select({ userId: projectAssignment.userId })
        .from(projectAssignment)
        .where(
          and(
            eq(projectAssignment.projectId, t.projectId),
            isNull(projectAssignment.removedAt),
          ),
        )
    ).map((r) => r.userId),
  );
  const mayAdd = can(actor, "projects.manage_assignments", registry);
  const out: AssigneeOption[] = [];
  for (const r of rows) {
    const onTeam = r.isOwner === true || team.has(r.id);
    if (onTeam) {
      out.push({ value: r.id, label: r.name, notOnTeam: false });
    } else if (mayAdd && r.roleActive && !r.roleArchivedAt) {
      out.push({ value: r.id, label: r.name, notOnTeam: true });
    }
  }
  return out;
}
