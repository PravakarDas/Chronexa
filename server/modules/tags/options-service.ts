// Choices for the tag forms: projects, tasks, applications and developers.
// Only records the actor can see. Offering a choice is not permission: the
// services check again.
import "server-only";
import { type SQL, and, asc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { assertQueryableFields } from "@/server/core/authz/fields";
import { scopeSubject } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee, role } from "../access/schema";
import { client } from "../clients/schema";
import { project } from "../projects/schema";
import { referenceOptions } from "../reference-data/options";
import { task } from "../tasks/schema";
import type { PickerPage, PickerRef } from "../timesheets/options-service";
import { visibleProjects } from "../timesheets/repository";
import { taskVisibleCondition } from "../timesheets/scope-sql";
import { MODULE, PROJECT_NOT_FOUND, creatableProjects } from "./repository";
import { pickerSchema, projectIdSchema, taskPickerSchema } from "./validation";

const PAGE_SIZE = 20;

/** Names or codes containing `q`, taken literally. */
function matches(
  q: string,
  ...columns: Parameters<typeof ilike>[0][]
): SQL | undefined {
  if (!q) return undefined;
  const term = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  return or(...columns.map((c) => ilike(c, term)));
}

const paged = <T>(rows: T[], page: number): PickerPage<T> => ({
  rows: rows.slice(0, PAGE_SIZE),
  page,
  hasMore: rows.length > PAGE_SIZE,
});

/** Applications: active ones for forms, inactive ones too for filters. */
export async function tagApplications(
  actor: Actor,
  opts: { includeInactive?: boolean } = {},
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view", registry);
  return referenceOptions(db, "zoho_application", opts);
}

/** Projects the actor may create tags in (not archived). */
export async function searchTagProjects(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  const grant = authorize(actor, "tags.create", registry);
  const f = parseInput(pickerSchema, input ?? {});
  const rows = await db
    .select({ id: project.id, code: project.code, name: project.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(
        creatableProjects(actor, grant, registry),
        isNull(project.archivedAt),
        isNull(client.archivedAt),
        matches(f.q, project.name, project.code),
      ),
    )
    .orderBy(asc(project.name), asc(project.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/** Visible tasks of one project (none without task access). */
export async function searchTagTasks(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "tags.view", registry);
  const f = parseInput(taskPickerSchema, input);
  const subject = scopeSubject(actor, registry);
  const rows = await db
    .select({ id: task.id, code: task.code, name: task.name })
    .from(task)
    .where(
      and(
        eq(task.projectId, f.projectId),
        taskVisibleCondition(
          actor.userId,
          subject.grantScope("tasks.view"),
          subject.grantScope("projects.view"),
        ),
        matches(f.q, task.name, task.code),
      ),
    )
    .orderBy(asc(task.name), asc(task.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/** Employees who can be selected on a tag of a visible project. */
export async function eligibleDevelopers(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ userId: string; name: string }[]> {
  authorize(actor, "tags.view", registry);
  assertQueryableFields(actor, MODULE, ["developers"], registry);
  const { projectId } = parseInput(projectIdSchema, input);
  if (!(await visibleProjects(db, actor, [projectId], registry)).has(projectId))
    throw notFound(PROJECT_NOT_FOUND);
  return db
    .select({ userId: user.id, name: user.name })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(
      and(
        eq(role.isActive, true),
        isNull(role.archivedAt),
        // The guards' own rule: active, and owner or current team member.
        sql`"chronexa_task_owner_eligible"(${projectId}::uuid, ${employee.userId})`,
      ),
    )
    .orderBy(asc(user.name), asc(user.id));
}
