// Record-scope SQL for Finance. Every financial record belongs to a
// project, and the scope conditions are on the unaliased `project` table:
// queries using them join `project` (never aliased) to their record.
// Plain SQL builders: no authorization calls and no other module's scope
// builders (Projects and Tasks conditions come from their own scope SQL,
// with the actor's grants passed in through ScopeSubject.grantScope), so
// nothing recurses. Tasks and Timesheets never reference Finance; Projects
// only calls clearContractRate() (contract-rate.ts), which uses no scope SQL.
import { type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Scope, ScopeSubject } from "@/server/core/registry/types";
import { projectScopeCondition } from "../projects/scope-sql";
import { task } from "../tasks/schema";
import { taskVisibleCondition } from "../timesheets/scope-sql";

/** finance "own": projects the employee owns. */
export function financeOwnProjects(userId: string): SQL {
  return projectScopeCondition(userId, "own")!;
}

/** The "assigned" part: projects the employee owns or is on the team of. */
export function financeAssignedProjects(userId: string): SQL {
  return projectScopeCondition(userId, "assigned")!;
}

/**
 * The base of every finance scope (All included): the project is inside
 * the actor's projects.view scope. undefined = no limit; SQL false without
 * projects.view (fails closed).
 */
export function financeVisibleProjects(
  userId: string,
  projectsViewScope: Scope | null,
): SQL | undefined {
  if (projectsViewScope === null) return sql`false`;
  return projectScopeCondition(userId, projectsViewScope);
}

/**
 * The task `taskId` is visible to the subject (tasks.view scope inside
 * projects.view). SQL false without tasks.view or with Tasks disabled.
 */
export function financeTaskVisible(
  taskId: AnyPgColumn | SQL,
  subject: ScopeSubject,
): SQL {
  const cond = taskVisibleCondition(
    subject.userId,
    subject.grantScope("tasks.view"),
    subject.grantScope("projects.view"),
  );
  return sql`exists (select 1 from ${task} where ${task.id} = ${taskId}${cond ? sql` and ${cond}` : sql``})`;
}
