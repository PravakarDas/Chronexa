// Database access shared by the timesheet services. No authorization here
// except the record scopes, which every lookup applies; the lock helpers
// re-check the actor's grants they are given.
//
// Lock order (docs/DATABASE.md "Timesheets lock order"; the migration 0013
// guards follow it):
//   1. lockActor()           – the actor's employee and role rows, modules
//   2. client(s)  FOR SHARE  – id order; a concurrent client archive waits
//   3. project(s) FOR SHARE  – id order; project lifecycle, team and owner
//                              changes take the project FOR UPDATE and wait
//   4. task(s)    FOR SHARE  – id order (the entry's old and new task)
//   5. time_entry FOR UPDATE – the entry being changed (planned hours: the
//                              time_budget or project_time_setting row)
//   6. the entry employee's row FOR SHARE, then their project_assignment
//      rows FOR SHARE (eligibility), then project_time_setting FOR SHARE
//   7. sessions: superseded and inserted under the entry's row lock
// Out-of-scope and missing entries, projects and tasks are all NOT_FOUND.
import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { companyTimeZone, instantToCompanyLocal } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { type Grant, grantOf } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { type EmployeeStatus, employee } from "../access/schema";
import { client } from "../clients/schema";
import { visibleClientCondition } from "../projects/repository";
import { project, projectAssignment } from "../projects/schema";
import { projectScopeCondition } from "../projects/scope-sql";
import { task } from "../tasks/schema";
import { DEFAULT_BILLABLE } from "./constants";
import { projectTimeSetting, timeEntry, timeEntrySession } from "./schema";
import { projectVisibleCondition, taskVisibleCondition } from "./scope-sql";

export const MODULE = "timesheets";

export const entryColumns = {
  id: timeEntry.id,
  userId: timeEntry.userId,
  projectId: timeEntry.projectId,
  taskId: timeEntry.taskId,
  workDate: timeEntry.workDate,
  mode: timeEntry.mode,
  enteredMinutes: timeEntry.enteredMinutes,
  sessionsMinutes: timeEntry.sessionsMinutes,
  overrideMinutes: timeEntry.overrideMinutes,
  overrideReason: timeEntry.overrideReason,
  durationMinutes: timeEntry.durationMinutes,
  billableMinutes: timeEntry.billableMinutes,
  nonBillableMinutes: timeEntry.nonBillableMinutes,
  description: timeEntry.description,
  clientRequestId: timeEntry.clientRequestId,
  requestHash: timeEntry.requestHash,
  voidedAt: timeEntry.voidedAt,
  voidedBy: timeEntry.voidedBy,
  voidReason: timeEntry.voidReason,
  replacedByEntryId: timeEntry.replacedByEntryId,
  version: timeEntry.version,
  createdBy: timeEntry.createdBy,
  updatedBy: timeEntry.updatedBy,
  createdAt: timeEntry.createdAt,
  updatedAt: timeEntry.updatedAt,
};

export type EntryRecord = NonNullable<
  Awaited<ReturnType<typeof findEntryInScope>>
>;

/** The project as the timesheet services need it. */
export interface ProjectTimeState {
  id: string;
  clientId: string;
  ownerUserId: string;
  statusCategory: "open" | "on_hold" | "completed" | "cancelled";
  archivedAt: Date | null;
  /** Company date the project was completed or cancelled, else null. */
  closedOn: string | null;
}

export const ARCHIVED_CLIENT_MESSAGE =
  "This project's client is archived, so its time records are read-only. Restore the client first.";
export const ARCHIVED_PROJECT_MESSAGE =
  "This project is archived, so its time records are read-only. Restore the project first.";
export const STALE_ENTRY_MESSAGE =
  "This time entry was changed by someone else. Reload and try again.";
export const STALE_PLANNED_MESSAGE =
  "These planned hours were changed by someone else. Reload and try again.";
export const STALE_SETTING_MESSAGE =
  "This billing default was changed by someone else. Reload and try again.";
export const VOIDED_MESSAGE =
  "This time entry is voided and cannot be changed.";
export const ENTRY_NOT_FOUND = "Time entry not found.";
export const PROJECT_NOT_FOUND = "Project not found.";
export const TASK_NOT_FOUND = "Task not found.";
export const CLIENT_NOT_FOUND = "Client not found.";
export const EMPLOYEE_NOT_FOUND = "Employee not found.";

type RowLock = "update" | "share";

/** One entry inside the grant's scope (base included), optionally locked. */
export async function findEntryInScope(
  tx: DbExecutor,
  actor: Actor,
  grant: Grant,
  entryId: string,
  registry: Registry,
  lock?: RowLock,
) {
  const q = tx
    .select(entryColumns)
    .from(timeEntry)
    .where(and(eq(timeEntry.id, entryId), scopeWhere(actor, grant, registry)))
    .limit(1);
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

/** The actor's projects.view, tasks.view scopes (null = none). */
export function viewScopes(actor: Actor, registry: Registry) {
  const subject = scopeSubject(actor, registry);
  return {
    projects: subject.grantScope("projects.view"),
    tasks: subject.grantScope("tasks.view"),
  };
}

const projectStateColumns = {
  id: project.id,
  clientId: project.clientId,
  ownerUserId: project.ownerUserId,
  statusCategory: project.statusCategory,
  archivedAt: project.archivedAt,
  actualCompletionDate: project.actualCompletionDate,
  cancelledAt: project.cancelledAt,
};

function closedOn(r: {
  statusCategory: string;
  actualCompletionDate: string | null;
  cancelledAt: Date | null;
}): string | null {
  if (r.statusCategory === "completed") return r.actualCompletionDate;
  if (r.statusCategory === "cancelled" && r.cancelledAt) {
    return instantToCompanyLocal(r.cancelledAt).date;
  }
  return null;
}

/** A project inside the actor's projects.view scope, optionally locked. */
export async function findVisibleProject(
  tx: DbExecutor,
  actor: Actor,
  projectId: string,
  registry: Registry,
  lock?: RowLock,
): Promise<ProjectTimeState | undefined> {
  const { projects } = viewScopes(actor, registry);
  if (projects === null) return undefined;
  const q = tx
    .select(projectStateColumns)
    .from(project)
    .where(
      and(
        eq(project.id, projectId),
        projectScopeCondition(actor.userId, projects),
      ),
    )
    .limit(1);
  const rows = lock ? await q.for(lock) : await q;
  const r = rows[0];
  return r
    ? {
        id: r.id,
        clientId: r.clientId,
        ownerUserId: r.ownerUserId,
        statusCategory: r.statusCategory,
        archivedAt: r.archivedAt,
        closedOn: closedOn(r),
      }
    : undefined;
}

/**
 * Steps 2–3 for one or more projects the actor can see: their clients FOR
 * SHARE in id order, then the projects FOR SHARE in id order, re-read inside
 * the projects.view scope (a team removal may have ended visibility while
 * waiting). Refuses archived clients and projects (read-only); completed
 * and cancelled projects stay writable (late time, corrections: D6).
 * The own-entry read exception never applies here: writes always need the
 * project visible.
 */
export async function lockProjectsForTime(
  tx: DbExecutor,
  me: Actor,
  projectIds: readonly string[],
  registry: Registry,
): Promise<Map<string, ProjectTimeState>> {
  const ids = [...new Set(projectIds)].sort();
  const seen = new Map<string, ProjectTimeState>();
  for (const id of ids) {
    const p = await findVisibleProject(tx, me, id, registry);
    if (!p) throw notFound(PROJECT_NOT_FOUND);
    seen.set(id, p);
  }
  const clientIds = [
    ...new Set([...seen.values()].map((p) => p.clientId)),
  ].sort();
  const clients = await tx
    .select({ id: client.id, archivedAt: client.archivedAt })
    .from(client)
    .where(inArray(client.id, clientIds))
    .orderBy(asc(client.id))
    .for("share");
  const archivedClients = new Set(
    clients.filter((c) => c.archivedAt !== null).map((c) => c.id),
  );
  const locked = new Map<string, ProjectTimeState>();
  for (const id of ids) {
    const p = await findVisibleProject(tx, me, id, registry, "share");
    if (!p) throw notFound(PROJECT_NOT_FOUND);
    locked.set(id, p);
  }
  for (const p of locked.values()) {
    if (archivedClients.has(p.clientId))
      throw conflict(ARCHIVED_CLIENT_MESSAGE);
    if (p.archivedAt) throw conflict(ARCHIVED_PROJECT_MESSAGE);
  }
  return locked;
}

export async function lockProjectForTime(
  tx: DbExecutor,
  me: Actor,
  projectId: string,
  registry: Registry,
): Promise<ProjectTimeState> {
  const m = await lockProjectsForTime(tx, me, [projectId], registry);
  return m.get(projectId)!;
}

export interface TaskTimeState {
  id: string;
  projectId: string;
  statusCategory: "open" | "on_hold" | "completed" | "cancelled";
}

/**
 * Step 4: tasks FOR SHARE in id order (hidden ones included: only locked,
 * never returned), then the `visible` ones re-read inside the actor's
 * tasks.view scope. Missing, hidden or another project's task: NOT_FOUND.
 * Tasks disabled or no tasks.view: every task is hidden.
 */
export async function lockTasksForTime(
  tx: DbExecutor,
  me: Actor,
  lockIds: readonly (string | null)[],
  visible: readonly { taskId: string; projectId: string }[],
  registry: Registry,
): Promise<Map<string, TaskTimeState>> {
  const ids = [...new Set(lockIds.filter((x): x is string => !!x))].sort();
  if (ids.length > 0) {
    await tx
      .select({ id: task.id })
      .from(task)
      .where(inArray(task.id, ids))
      .orderBy(asc(task.id))
      .for("share");
  }
  const out = new Map<string, TaskTimeState>();
  if (visible.length === 0) return out;
  const { projects, tasks } = viewScopes(me, registry);
  const cond = taskVisibleCondition(me.userId, tasks, projects);
  for (const v of visible) {
    const [r] = await tx
      .select({
        id: task.id,
        projectId: task.projectId,
        statusCategory: task.statusCategory,
      })
      .from(task)
      .where(and(eq(task.id, v.taskId), eq(task.projectId, v.projectId), cond));
    if (!r) throw notFound(TASK_NOT_FOUND);
    out.set(r.id, r);
  }
  return out;
}

/**
 * The transaction's now(): the authoritative clock of a write. The 0013
 * guards check future work dates and session ends against the same value,
 * so the service and the database refuse exactly the same input.
 */
export async function transactionNow(tx: DbExecutor): Promise<Date> {
  const r = await tx.execute<{ now: Date | string }>(sql`select now() as now`);
  return new Date(r.rows[0].now);
}

/** The employee's status, their row locked FOR SHARE (step 6). */
export async function lockEmployeeShared(
  tx: DbExecutor,
  userId: string,
): Promise<EmployeeStatus | undefined> {
  const [r] = await tx
    .select({ status: employee.status })
    .from(employee)
    .where(eq(employee.userId, userId))
    .for("share");
  return r?.status;
}

/**
 * Eligibility on a work date (approved D7), with the employee's assignment
 * rows of the project locked FOR SHARE (so a concurrent team removal waits
 * or is seen). An employee is eligible when:
 *   - active and the project owner or a current team member; or
 *   - one of their team assignment periods covers the work date: assigned
 *     on or before it and not removed before it, both dates taken in the
 *     company timezone (Asia/Dhaka). The removal day itself is covered.
 * Creating a new entry also needs the employee to be active (checked by the
 * caller); corrections of existing entries do not.
 */
export async function eligibleOn(
  tx: DbExecutor,
  p: Pick<ProjectTimeState, "id" | "ownerUserId">,
  userId: string,
  status: EmployeeStatus,
  workDate: string,
): Promise<boolean> {
  const tz = companyTimeZone();
  const rows = await tx
    .select({
      current: sql<boolean>`${projectAssignment.removedAt} is null`,
      covers: sql<boolean>`(${projectAssignment.assignedAt} at time zone ${tz})::date <= ${workDate}::date
        and (${projectAssignment.removedAt} is null
             or (${projectAssignment.removedAt} at time zone ${tz})::date >= ${workDate}::date)`,
    })
    .from(projectAssignment)
    .where(
      and(
        eq(projectAssignment.projectId, p.id),
        eq(projectAssignment.userId, userId),
      ),
    )
    .orderBy(asc(projectAssignment.id))
    .for("share");
  if (rows.some((r) => r.covers)) return true;
  if (status !== "active") return false;
  return p.ownerUserId === userId || rows.some((r) => r.current);
}

/** The project's billing default (FOR SHARE); no row = billable. */
export async function billingDefault(
  tx: DbExecutor,
  projectId: string,
): Promise<boolean> {
  const [r] = await tx
    .select({ billable: projectTimeSetting.billableByDefault })
    .from(projectTimeSetting)
    .where(eq(projectTimeSetting.projectId, projectId))
    .for("share");
  return r?.billable ?? DEFAULT_BILLABLE;
}

/**
 * Whether a create (or a move's replacement) for `employeeUserId` in the
 * project is inside the actor's timesheets.create scope:
 *   own      → only for themselves;
 *   assigned → themselves, or anyone in a project they own or are on the
 *              team of;
 *   all      → anyone.
 */
export function createScopeAllows(
  me: Actor,
  grant: Grant,
  employeeUserId: string,
  p: ProjectTimeState,
  myTeam: boolean,
): boolean {
  if (employeeUserId === me.userId) return true;
  if (grant.scope === "all") return true;
  if (grant.scope === "assigned") return p.ownerUserId === me.userId || myTeam;
  return false;
}

/** Whether the actor is a current team member of the project. */
export async function isCurrentMember(
  tx: DbExecutor,
  projectId: string,
  userId: string,
): Promise<boolean> {
  const [r] = await tx
    .select({ id: projectAssignment.id })
    .from(projectAssignment)
    .where(
      and(
        eq(projectAssignment.projectId, projectId),
        eq(projectAssignment.userId, userId),
        isNull(projectAssignment.removedAt),
      ),
    )
    .limit(1);
  return r !== undefined;
}

/** Current (not superseded) sessions of an entry, in start order. */
export async function currentSessions(tx: DbExecutor, entryId: string) {
  return tx
    .select({
      id: timeEntrySession.id,
      startedAt: timeEntrySession.startedAt,
      endedAt: timeEntrySession.endedAt,
      minutes: timeEntrySession.minutes,
    })
    .from(timeEntrySession)
    .where(
      and(
        eq(timeEntrySession.timeEntryId, entryId),
        isNull(timeEntrySession.supersededAt),
      ),
    )
    .orderBy(asc(timeEntrySession.startedAt), asc(timeEntrySession.id));
}

// ---------------------------------------------------------------- references

export interface ProjectRef {
  id: string;
  code: string;
  name: string;
  clientId: string;
}
export interface TaskRef {
  id: string;
  code: string;
  name: string;
  projectId: string;
  parentTaskId: string | null;
  statusCategory: "open" | "on_hold" | "completed" | "cancelled";
}
export interface ClientRef {
  id: string;
  code: string;
  name: string;
}

/** The projects among `ids` the actor can see (projects.view). */
export async function visibleProjects(
  tx: DbExecutor,
  actor: Actor,
  ids: readonly string[],
  registry: Registry,
): Promise<Map<string, ProjectRef>> {
  const list = [...new Set(ids)];
  if (list.length === 0) return new Map();
  const { projects } = viewScopes(actor, registry);
  const rows = await tx
    .select({
      id: project.id,
      code: project.code,
      name: project.name,
      clientId: project.clientId,
    })
    .from(project)
    .where(
      and(
        inArray(project.id, list),
        projectVisibleCondition(actor.userId, projects),
      ),
    );
  return new Map(rows.map((r) => [r.id, r]));
}

/** The tasks among `ids` the actor can see (tasks.view, Tasks enabled). */
export async function visibleTasks(
  tx: DbExecutor,
  actor: Actor,
  ids: readonly (string | null)[],
  registry: Registry,
): Promise<Map<string, TaskRef>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (list.length === 0) return new Map();
  const { projects, tasks } = viewScopes(actor, registry);
  if (tasks === null) return new Map();
  const rows = await tx
    .select({
      id: task.id,
      code: task.code,
      name: task.name,
      projectId: task.projectId,
      parentTaskId: task.parentTaskId,
      statusCategory: task.statusCategory,
    })
    .from(task)
    .where(
      and(
        inArray(task.id, list),
        taskVisibleCondition(actor.userId, tasks, projects),
      ),
    );
  return new Map(rows.map((r) => [r.id, r]));
}

/** The clients among `ids` the actor can see (clients.view). */
export async function visibleClients(
  tx: DbExecutor,
  actor: Actor,
  ids: readonly string[],
  registry: Registry,
): Promise<Map<string, ClientRef>> {
  const list = [...new Set(ids)];
  if (list.length === 0) return new Map();
  const rows = await tx
    .select({ id: client.id, code: client.code, name: client.name })
    .from(client)
    .where(
      and(inArray(client.id, list), visibleClientCondition(actor, registry)),
    );
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Whether the viewer's timesheets.view scope covers every entry of the
 * project: All, or Assigned for a project they own or are on the team of.
 * Otherwise totals are labelled partial, never presented as complete.
 */
export async function coversWholeProject(
  tx: DbExecutor,
  actor: Actor,
  viewGrant: Grant,
  p: Pick<ProjectTimeState, "id" | "ownerUserId">,
): Promise<boolean> {
  if (viewGrant.scope === "all") return true;
  if (viewGrant.scope !== "assigned") return false;
  if (p.ownerUserId === actor.userId) return true;
  return isCurrentMember(tx, p.id, actor.userId);
}

/** timesheets.view grant or null (module off, not granted). */
export function viewGrantOf(actor: Actor, registry: Registry): Grant | null {
  return grantOf(actor, "timesheets.view", registry);
}
