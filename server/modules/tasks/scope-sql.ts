// Record-scope SQL for tasks and milestones, used by the Tasks module
// definition, the repository and (later) the services and reports. Plain SQL
// builders over column references: no authorization calls and no other
// module's scope builders. The Projects scope is applied from the actor's
// projects.view grant (ScopeSubject.grantScope), never by evaluating the
// Projects scope builders, so nothing recurses.
//
// The conditions reference the unaliased tables "task", "milestone" and
// "project" (correlated subqueries), like every other module's scope SQL:
// queries that use them must not alias those tables.
import { type SQL, and, eq, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Scope } from "@/server/core/registry/types";
import { project } from "../projects/schema";
import { projectScopeCondition } from "../projects/scope-sql";
import { milestone, task, taskAssignment } from "./schema";

/** Tasks the employee owns (tasks.view "own"). */
export function ownTasks(userId: string): SQL {
  return eq(task.ownerUserId, userId);
}

/**
 * The "assigned" part of tasks.view (D2): tasks with a current assignment of
 * the employee, plus every task of a project the employee owns or is
 * currently assigned to (project team). Combined with ownTasks by the
 * engine. Removed assignments grant nothing.
 */
export function assignedTasks(userId: string): SQL {
  const currentTaskAssignment = sql`exists (select 1 from ${taskAssignment} where ${taskAssignment.taskId} = ${task.id} and ${taskAssignment.userId} = ${userId} and ${taskAssignment.removedAt} is null)`;
  const projectOfMine = sql`exists (select 1 from ${project} where ${and(
    eq(project.id, task.projectId),
    projectScopeCondition(userId, "assigned"),
  )})`;
  return or(currentTaskAssignment, projectOfMine)!;
}

/**
 * Projects visible under a projects.view scope, as a condition on a
 * project id column (task.project_id, milestone.project_id). undefined
 * means every project; null scope (no projects.view, Projects disabled, a
 * prerequisite missing) means none.
 */
export function visibleProjectOf(
  projectIdColumn: AnyPgColumn,
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  if (projectsViewScope === null) return sql`false`;
  const cond = projectScopeCondition(userId, projectsViewScope);
  if (cond === undefined) return undefined;
  return sql`exists (select 1 from ${project} where ${and(
    sql`${project.id} = ${projectIdColumn}`,
    cond,
  )})`;
}

/**
 * The base of every tasks.view / tasks.view_activity scope (C2): the task's
 * project must be inside the actor's projects.view scope, whatever the task
 * scope (All included).
 */
export function tasksInVisibleProjects(
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  return visibleProjectOf(task.projectId, userId, projectsViewScope);
}

/**
 * Milestones visible to a holder of tasks.view (any scope): those of
 * projects inside the actor's projects.view scope. The caller has already
 * authorised tasks.view.
 */
export function milestonesInVisibleProjects(
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  return visibleProjectOf(milestone.projectId, userId, projectsViewScope);
}
