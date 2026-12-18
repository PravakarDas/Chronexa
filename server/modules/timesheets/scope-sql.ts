// Record-scope SQL for time entries and planned hours, used by the module
// definition, the repository and the services. Plain SQL builders over
// column references: no authorization calls and no other module's scope
// builders. The Projects and Tasks scopes are applied from the actor's
// grants (ScopeSubject.grantScope), through those modules' own scope SQL
// (projects/scope-sql.ts, tasks/scope-sql.ts), never by evaluating their
// registry scope builders, so nothing recurses (Tasks and Projects never
// reference Timesheets).
//
// The conditions reference the unaliased tables "time_entry", "project" and
// "task" (correlated subqueries), like every other module's scope SQL:
// queries that use them must not alias those tables.
import { type SQL, and, eq, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Scope } from "@/server/core/registry/types";
import { project } from "../projects/schema";
import { projectScopeCondition } from "../projects/scope-sql";
import { task } from "../tasks/schema";
import { assignedTasks, ownTasks, visibleProjectOf } from "../tasks/scope-sql";
import { timeBudget, timeEntry } from "./schema";

/** Entries of the employee (timesheets.view "own"). */
export function ownEntries(userId: string): SQL {
  return eq(timeEntry.userId, userId);
}

/**
 * The "assigned" part (approved D9): entries of projects the employee owns
 * or is currently on the team of. Combined with ownEntries by the engine.
 */
export function assignedEntries(userId: string): SQL {
  return sql`exists (select 1 from ${project} where ${and(
    eq(project.id, timeEntry.projectId),
    projectScopeCondition(userId, "assigned"),
  )})`;
}

/**
 * The base of every timesheets scope (All included): the entry's project is
 * inside the actor's projects.view scope, OR the entry is the actor's own.
 * The second part is the narrow historical read exception: employees keep
 * seeing their own entries after leaving a project (BUSINESS_RULES
 * "Timesheets"). It is a read rule only: every write also requires the
 * project to be visible (repository.lockProjectForTime), and the services
 * never return the name, id or other details of a project, task or client
 * the actor cannot see. undefined = no limit; fails closed to own entries
 * without projects.view.
 */
export function entriesInVisibleProjects(
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  const visible = visibleProjectOf(
    timeEntry.projectId,
    userId,
    projectsViewScope,
  );
  if (visible === undefined) return undefined;
  return or(eq(timeEntry.userId, userId), visible);
}

/** Projects visible under a projects.view scope, as a condition on `project`. */
export function projectVisibleCondition(
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  if (projectsViewScope === null) return sql`false`;
  return projectScopeCondition(userId, projectsViewScope);
}

/**
 * Tasks visible under a tasks.view scope (own/assigned/all, plus the
 * projects.view base of Tasks), as a condition on the unaliased `task`
 * table. Mirrors the Tasks module definition without evaluating it.
 * undefined = every task; SQL false when the grant is missing.
 */
export function taskVisibleCondition(
  userId: string,
  tasksViewScope: Scope | null,
  projectsViewScope: Scope | null,
): SQL | undefined {
  if (tasksViewScope === null) return sql`false`;
  const base = visibleProjectOf(task.projectId, userId, projectsViewScope);
  const record =
    tasksViewScope === "all"
      ? undefined
      : tasksViewScope === "own"
        ? ownTasks(userId)
        : or(ownTasks(userId), assignedTasks(userId));
  if (base === undefined) return record;
  return record === undefined ? base : and(base, record);
}

/**
 * Planned-hour rows visible to a holder of timesheets.view (any scope):
 * project rows of visible projects; task rows only when the task is
 * visible too (tasks.view). Never widened by the own-entry exception.
 */
export function budgetsVisibleCondition(
  userId: string,
  projectsViewScope: Scope | null,
  tasksViewScope: Scope | null,
): SQL | undefined {
  const inProject = visibleProjectOf(
    timeBudget.projectId,
    userId,
    projectsViewScope,
  );
  const taskCond = taskVisibleCondition(
    userId,
    tasksViewScope,
    projectsViewScope,
  );
  const taskOk = sql`(${timeBudget.taskId} is null or exists (select 1 from ${task} where ${and(
    sql`${task.id} = ${timeBudget.taskId}`,
    taskCond,
  )}))`;
  return inProject === undefined ? taskOk : and(inProject, taskOk);
}

/** Visible-project condition on any project id column. */
export function projectIdVisible(
  column: AnyPgColumn,
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  return visibleProjectOf(column, userId, projectsViewScope);
}
