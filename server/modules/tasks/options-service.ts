// Choices for the task forms and filters (T11). Every list is computed on
// the server inside the viewer's scope; the services re-check every chosen
// id under lock, so these lists are a convenience, never a permission.
import "server-only";
import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { project, projectAssignment } from "../projects/schema";
import { CLIENT_NOTES_KEY } from "./client-notes-service";
import { MAX_TASK_DEPTH, OPEN_TASK_CATEGORIES } from "./constants";
import { findTaskInScope, findVisibleProject } from "./repository";
import { milestone, task, taskAssignment } from "./schema";
import { type TaskStatusOption, listTaskStatuses } from "./status-service";
import { projectIdSchema, taskIdSchema } from "./validation";

export interface Choice {
  value: string;
  label: string;
  active: boolean;
}

export interface TaskFormOptions {
  /** Open tasks that can take one more level of subtasks. */
  parents: Choice[];
  /** Open milestones of the project. */
  milestones: Choice[];
  /**
   * Eligible owners (project owner and current team, active). Empty unless
   * the viewer may choose another owner (tasks.view at All).
   */
  owners: Choice[];
  canChooseOwner: boolean;
  /** tasks.manage_visibility: without it the visibility is read-only. */
  canManageVisibility: boolean;
  /** tasks.manage_client_notes: without it the form has no client notes. */
  canManageClientNotes: boolean;
}

/** Ids of the task and every descendant (a task cannot move under them). */
async function selfAndDescendants(taskId: string): Promise<string[]> {
  const r = await db.execute<{ id: string }>(sql`
    with recursive d(id, depth) as (
      select ${taskId}::uuid, 0
      union all
      select t.id, d.depth + 1 from ${task} t join d on t.parent_task_id = d.id
       where d.depth <= ${MAX_TASK_DEPTH + 1}
    )
    select id from d`);
  return r.rows.map((x) => x.id);
}

/**
 * Options for creating a task in `projectId`, or editing `taskId` (which
 * excludes the task and its descendants as parents).
 */
export async function taskFormOptions(
  actor: Actor,
  input: { projectId: string; taskId?: string },
  registry: Registry = appRegistry,
): Promise<TaskFormOptions> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const projectId = parseInput(projectIdSchema, input.projectId);
  const p = await findVisibleProject(db, actor, projectId, registry);
  if (!p) throw notFound("Project not found.");
  let excluded: string[] = [];
  if (input.taskId) {
    const id = parseInput(taskIdSchema, input.taskId);
    const t = await findTaskInScope(db, actor, viewGrant, id, registry);
    if (!t || t.projectId !== projectId) throw notFound("Task not found.");
    excluded = await selfAndDescendants(id);
  }
  // Level of each candidate: parents must be at most MAX_TASK_DEPTH - 1 deep.
  const depth = await db.execute<{ id: string; level: number }>(sql`
    with recursive lv(id, level) as (
      select id, 1 from ${task}
       where project_id = ${projectId} and parent_task_id is null
      union all
      select t.id, lv.level + 1 from ${task} t join lv on t.parent_task_id = lv.id
       where lv.level < ${MAX_TASK_DEPTH}
    )
    select id, level from lv`);
  const levelOf = new Map(depth.rows.map((r) => [r.id, Number(r.level)]));
  const parents = await db
    .select({ id: task.id, code: task.code, name: task.name })
    .from(task)
    .where(
      and(
        eq(task.projectId, projectId),
        scopeWhere(actor, viewGrant, registry),
        inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
        excluded.length ? notInArray(task.id, excluded) : undefined,
      ),
    )
    .orderBy(sql`length(${task.code})`, asc(task.code))
    .limit(500);
  const milestones = await db
    .select({ id: milestone.id, name: milestone.name })
    .from(milestone)
    .where(
      and(eq(milestone.projectId, projectId), eq(milestone.status, "open")),
    )
    .orderBy(asc(milestone.sortOrder), asc(milestone.name));
  const canChooseOwner = viewGrant.scope === "all";
  const owners = canChooseOwner
    ? await db
        .select({ id: user.id, name: user.name })
        .from(employee)
        .innerJoin(user, eq(user.id, employee.userId))
        .where(
          and(
            eq(employee.status, "active"),
            sql`(${employee.userId} = ${p.ownerUserId} or exists (
              select 1 from ${projectAssignment}
               where ${projectAssignment.projectId} = ${projectId}
                 and ${projectAssignment.userId} = ${employee.userId}
                 and ${projectAssignment.removedAt} is null))`,
          ),
        )
        .orderBy(asc(user.name))
    : [];
  return {
    parents: parents
      .filter((t) => (levelOf.get(t.id) ?? MAX_TASK_DEPTH) < MAX_TASK_DEPTH)
      .map((t) => ({
        value: t.id,
        label: `${t.code} · ${t.name}`,
        active: true,
      })),
    milestones: milestones.map((m) => ({
      value: m.id,
      label: m.name,
      active: true,
    })),
    owners: owners.map((o) => ({ value: o.id, label: o.name, active: true })),
    canChooseOwner,
    canManageVisibility: can(actor, "tasks.manage_visibility", registry),
    canManageClientNotes: can(actor, CLIENT_NOTES_KEY, registry),
  };
}

export interface TaskFilterOptions {
  statuses: TaskStatusOption[];
  projects: Choice[];
  /** Owners and assignees of tasks the viewer can see. */
  people: Choice[];
}

/** Filter choices for /tasks: only values found among visible tasks. */
export async function taskFilterOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<TaskFilterOptions> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const scope = scopeWhere(actor, viewGrant, registry);
  const projects = await db
    .selectDistinct({ id: project.id, code: project.code, name: project.name })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .where(and(scope, isNull(project.archivedAt)))
    .orderBy(project.code, project.name, project.id)
    .limit(500);
  const owners = await db
    .selectDistinct({ id: user.id, name: user.name })
    .from(task)
    .innerJoin(user, eq(user.id, task.ownerUserId))
    .where(scope)
    .limit(500);
  const assignees = await db
    .selectDistinct({ id: user.id, name: user.name })
    .from(task)
    .innerJoin(taskAssignment, eq(taskAssignment.taskId, task.id))
    .innerJoin(user, eq(user.id, taskAssignment.userId))
    .where(and(scope, isNull(taskAssignment.removedAt)))
    .limit(500);
  const people = new Map<string, string>();
  for (const r of [...owners, ...assignees]) people.set(r.id, r.name);
  return {
    statuses: await listTaskStatuses(actor, registry),
    projects: projects.map((p) => ({
      value: p.id,
      label: `${p.code} · ${p.name}`,
      active: true,
    })),
    people: [...people.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label, active: true })),
  };
}
