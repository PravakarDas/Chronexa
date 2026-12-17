// Employee assignments. An assignment is a period: adding creates a row,
// removing records removed_at/by once; re-adding creates a new period.
// Nothing is deleted. Only active employees (with an active role) can be
// newly assigned; their employee row is locked FOR SHARE so a concurrent
// deactivation waits (the database checks the same).
//
// An assignment grants no role and no permission. It only widens the
// records that permissions held at the Assigned scope apply to (projects,
// and clients through projects). Deactivated employees keep their current
// assignments but have no access at all; reactivating them restores access
// through assignments that are still current.
//
// Deadlocks: every transaction locks the actor's own employee row FOR SHARE
// (lockActor) and assignees' rows FOR SHARE. Shared locks never conflict
// with each other, so two employees assigning each other at the same time
// cannot deadlock; a deactivation (row lock) simply waits.
//
// Tasks (C3): removing someone from the team ends their task assignments in
// the project and passes their open tasks to the project owner, in the same
// transaction (audited with the reason team_removal). Nothing changes when
// the removed employee is the project owner (they stay eligible). Their
// tasks and task assignments are locked after the project (FOR UPDATE, id
// order) and changed after the removal is recorded. This needs only
// projects.manage_assignments, also when the Tasks module is disabled.
import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import {
  applyTeamRemoval,
  lockMemberWork,
  throwTaskGuardError,
} from "../tasks/public-api";
import {
  activeEmployeeOptions,
  lockActiveEmployees,
  lockProjectForChange,
  rethrowProjectError,
  userNames,
} from "./repository";
import { projectAssignment } from "./schema";
import { addAssignmentSchema, removeAssignmentSchema } from "./validation";

export async function addAssignment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ assignmentId: string }> {
  authorize(actor, "projects.manage_assignments", registry);
  const data = parseInput(addAssignmentSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.manage_assignments"],
        data.projectId,
        registry,
      );
      const active = await lockActiveEmployees(tx, [data.userId]);
      if (!active.has(data.userId)) {
        throw conflict("Only active employees can be assigned to projects.", {
          field: "userId",
        });
      }
      const [current] = await tx
        .select({ id: projectAssignment.id })
        .from(projectAssignment)
        .where(
          and(
            eq(projectAssignment.projectId, target.id),
            eq(projectAssignment.userId, data.userId),
            isNull(projectAssignment.removedAt),
          ),
        );
      if (current) {
        throw conflict("This employee is already assigned to the project.");
      }
      const [row] = await tx
        .insert(projectAssignment)
        .values({
          projectId: target.id,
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
        entityId: target.id,
        after: {
          assignmentId: row.id,
          userId: data.userId,
          employeeName: names.get(data.userId) ?? null,
        },
        context: auditContext(me),
      });
      return { assignmentId: row.id };
    });
  } catch (e) {
    throwTaskGuardError(e);
    rethrowProjectError(e);
  }
}

export async function removeAssignment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ removed: true }> {
  authorize(actor, "projects.manage_assignments", registry);
  const data = parseInput(removeAssignmentSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockProjectForChange(
        tx,
        actor,
        ["projects.manage_assignments"],
        data.projectId,
        registry,
      );
      const [a] = await tx
        .select({
          id: projectAssignment.id,
          userId: projectAssignment.userId,
          removedAt: projectAssignment.removedAt,
        })
        .from(projectAssignment)
        .where(
          and(
            eq(projectAssignment.id, data.assignmentId),
            eq(projectAssignment.projectId, target.id),
          ),
        )
        .for("update");
      if (!a) throw notFound("Assignment not found.");
      if (a.removedAt) throw conflict("This assignment was already removed.");
      // Their open tasks and task assignments here (none to change when they
      // own the project: they stay eligible).
      const work =
        a.userId === target.ownerUserId
          ? null
          : await lockMemberWork(tx, target.id, a.userId);
      await tx
        .update(projectAssignment)
        .set({ removedAt: new Date(), removedBy: me.userId })
        .where(eq(projectAssignment.id, a.id));
      if (work) {
        await applyTeamRemoval(
          tx,
          { userId: me.userId, context: auditContext(me) },
          work,
          target.ownerUserId,
        );
      }
      const names = await userNames(tx, [a.userId]);
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project.assignment_removed",
        entityType: "project",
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
    throwTaskGuardError(e);
    rethrowProjectError(e);
  }
}

/**
 * Employees who can be newly assigned: active employees with an active
 * role. Only id and name are exposed (no email, role or job details).
 */
export async function assignableEmployees(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  authorize(actor, "projects.manage_assignments", registry);
  return activeEmployeeOptions(db);
}
