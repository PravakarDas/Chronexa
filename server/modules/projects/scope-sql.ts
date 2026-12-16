// Record-scope SQL for projects, shared by the Projects module definition
// and by the Clients module's "assigned" scope. Plain SQL builders over
// column references: no authorization calls and no other module's scope
// builders, so Clients → Projects never recurses.
import { type SQL, and, eq, isNull, or, sql } from "drizzle-orm";
import type { Scope } from "@/server/core/registry/types";
import { client } from "../clients/schema";
import { project, projectAssignment } from "./schema";

/** The employee has a current (not removed) assignment on `project`. */
export function currentAssignmentOf(userId: string): SQL {
  return sql`exists (select 1 from ${projectAssignment} where ${projectAssignment.projectId} = ${project.id} and ${projectAssignment.userId} = ${userId} and ${projectAssignment.removedAt} is null)`;
}

/** Projects owned by the employee (projects.view "own"). */
export function ownProjects(userId: string): SQL {
  return eq(project.ownerUserId, userId);
}

/** Projects the employee currently works on (the "assigned" part). */
export function assignedProjects(userId: string): SQL {
  return currentAssignmentOf(userId);
}

/**
 * The project condition for a projects.view scope (undefined = every
 * project). Own = owned; Assigned = owned or currently assigned.
 */
export function projectScopeCondition(
  userId: string,
  scope: Scope,
): SQL | undefined {
  if (scope === "all") return undefined;
  if (scope === "own") return ownProjects(userId);
  return or(ownProjects(userId), assignedProjects(userId));
}

/**
 * Clients reached through projects, for clients.view at Assigned scope.
 * Approved rule (2026-12-16): a client qualifies when a NON-ARCHIVED project
 * of it (any status category) is owned by the employee or has a current
 * assignment of the employee, AND the employee's projects.view scope allows
 * that project. Only the employee's own relationship counts, even with
 * projects.view at All: All lets them see every project, but only their
 * own projects extend their client access.
 *
 *   projects.view own       → owned projects only
 *   projects.view assigned  → owned or currently assigned projects
 *   projects.view all       → owned or currently assigned projects
 *   no projects.view, Projects module disabled, prerequisite missing
 *                           → nothing (fails closed)
 *
 * Inactive employees have no access at all (authorize()), and removed
 * assignments and archived projects never count.
 */
export function clientsReachedThroughProjects(
  userId: string,
  projectsViewScope: Scope | null,
): SQL {
  if (projectsViewScope === null) return sql`false`;
  const relation =
    projectsViewScope === "own"
      ? ownProjects(userId)
      : or(ownProjects(userId), assignedProjects(userId))!;
  return sql`exists (select 1 from ${project} where ${and(
    eq(project.clientId, client.id),
    isNull(project.archivedAt),
    relation,
  )})`;
}
