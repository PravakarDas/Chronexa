// Shared setup for the task service tests (T4–T7). Synthetic data only.
// Database-level helpers (plain SQL, races) are in helpers.ts.
import { and, asc, eq, isNull } from "drizzle-orm";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import type { Scope } from "@/server/core/registry/types";
import { milestone, task, taskAssignment } from "@/server/modules/tasks/schema";
import { employeeWith, makeClient } from "../../clients/tests/helpers";
import { FULL, makeProject } from "../../projects/tests/helpers";

type Grants = ReadonlyArray<readonly [string, Scope | null]>;

/** Every task action, view and activity at All. */
export const TASKS_ALL: Grants = [
  ["tasks.view", "all"],
  ["tasks.view_activity", "all"],
  ["tasks.create", null],
  ["tasks.update", null],
  ["tasks.assign", null],
  ["tasks.change_status", null],
  ["tasks.cancel", null],
  ["tasks.manage_dependencies", null],
  ["tasks.manage_milestones", null],
  ["tasks.manage_visibility", null],
  ["tasks.manage_milestone_visibility", null],
  ["tasks.manage_client_notes", null],
];

/** Task actions with tasks.view / view_activity at the given scope. */
export function tasksAt(scope: Scope): Grants {
  return TASKS_ALL.map(([k, s]) => [k, s === null ? null : scope] as const);
}

/** Projects and clients at All, plus every task action at All. */
export const EVERYTHING: Grants = [...FULL, ...TASKS_ALL];

/** The same grants without some permissions. */
export function withoutKeys(grants: Grants, keys: readonly string[]): Grants {
  return grants.filter(([k]) => !keys.includes(k));
}

export { employeeWith, makeClient, makeProject };

/** An employee who can do everything with projects and tasks. */
export async function taskBoss(name = "Task Boss") {
  return employeeWith(EVERYTHING, name);
}

/** A boss, a client and an open project owned by the boss (services). */
export async function serviceWorld() {
  const boss = await taskBoss();
  const { projectId, clientId } = await makeProject(boss.actor);
  return { boss, projectId, clientId };
}

/** Adds an employee to a project team (plain SQL, like the T2 tests). */
export async function onTeam(projectId: string, userId: string) {
  await pool.query(
    "insert into project_assignment (project_id, user_id) values ($1, $2)",
    [projectId, userId],
  );
}

export async function taskOf(id: string) {
  const [r] = await db.select().from(task).where(eq(task.id, id));
  return r;
}

export async function milestoneOf(id: string) {
  const [r] = await db.select().from(milestone).where(eq(milestone.id, id));
  return r;
}

/** Current task assignments of a task (user ids, sorted). */
export async function currentAssignees(taskId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: taskAssignment.userId })
    .from(taskAssignment)
    .where(
      and(eq(taskAssignment.taskId, taskId), isNull(taskAssignment.removedAt)),
    );
  return rows.map((r) => r.userId).sort();
}

/** Audit entries of one record, oldest first. */
export async function auditOf(entityType: string, entityId: string) {
  return db
    .select({
      action: auditLog.action,
      actorUserId: auditLog.actorUserId,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(
      and(eq(auditLog.entityType, entityType), eq(auditLog.entityId, entityId)),
    )
    .orderBy(asc(auditLog.occurredAt));
}

/** Audit entries with one action (any record), oldest first. */
export async function auditWithAction(action: string) {
  return db
    .select({
      entityType: auditLog.entityType,
      entityId: auditLog.entityId,
      actorUserId: auditLog.actorUserId,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(eq(auditLog.action, action))
    .orderBy(asc(auditLog.occurredAt));
}

/** JSON of anything, for "does not contain" checks. */
export function blob(v: unknown): string {
  return JSON.stringify(v);
}
