// What the Tags pages need around the services: which sections and operations
// to offer, pickers, form choices and names for URL filters. Only records the
// actor can see. Offering something is not permission: the services check
// again.
import "server-only";
import { type SQL, and, asc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { assertQueryableFields, canField } from "@/server/core/authz/fields";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee, role } from "../access/schema";
import { client } from "../clients/schema";
import { visibleClientCondition } from "../projects/repository";
import { project } from "../projects/schema";
import { referenceOptions } from "../reference-data/options";
import { task } from "../tasks/schema";
import type { PickerPage, PickerRef } from "../timesheets/options-service";
import {
  visibleClients,
  visibleProjects,
  visibleTasks,
} from "../timesheets/repository";
import {
  projectVisibleCondition,
  taskVisibleCondition,
} from "../timesheets/scope-sql";
import { TAG_TRANSITIONS } from "./constants";
import { ARCHIVED_CLIENT_MESSAGE, ARCHIVED_PROJECT_MESSAGE } from "./errors";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  TAG_NOT_FOUND,
  creatableProjects,
  findTagInScope,
} from "./repository";
import {
  type TagStatus,
  tag,
  tagCommission,
  tagCommissionShare,
  tagDeveloper,
} from "./schema";
import {
  pickerSchema,
  projectIdSchema,
  projectPickerSchema,
  tagIdSchema,
  taskPickerSchema,
} from "./validation";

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

// ---------------------------------------------------------------- access

/** The parts of the Tags area the actor can open. */
export function tagSections(actor: Actor, registry: Registry = appRegistry) {
  const has = (key: string) => can(actor, key, registry);
  return {
    tags: has("tags.view"),
    commissions: has("tags.view_own_commissions"),
    reports: has("tags.view_reports"),
    rules:
      has("tags.view") &&
      canField(actor, MODULE, "commissions", "read", registry),
  };
}
export type TagSections = ReturnType<typeof tagSections>;

/** Operations to offer for one tag in the actor's scope. */
export async function tagAccess(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const view = authorize(actor, "tags.view", registry);
  const { tagId } = parseInput(tagIdSchema, input);
  const t = await findTagInScope(db, actor, view, tagId, registry);
  if (!t) throw notFound(TAG_NOT_FOUND);
  const [p] = await db
    .select({
      archivedAt: project.archivedAt,
      clientArchivedAt: client.archivedAt,
    })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(eq(project.id, t.projectId));
  const readOnlyReason = p.clientArchivedAt
    ? ARCHIVED_CLIENT_MESSAGE
    : p.archivedAt
      ? ARCHIVED_PROJECT_MESSAGE
      : null;
  /** The action is granted at a scope that covers this writable tag. */
  const may = async (key: string) => {
    const g = readOnlyReason ? null : grantOf(actor, key, registry);
    return !!g && !!(await findTagInScope(db, actor, g, tagId, registry));
  };
  const edit = (group: string) =>
    canField(actor, MODULE, group, "edit", registry);
  const corrects =
    (await may("tags.correct_commissions")) && edit("commissions");
  const transitions: TagStatus[] = (await may("tags.change_status"))
    ? TAG_TRANSITIONS[t.status].filter(
        // Undoing a tagging reverses its commission.
        (to) => t.status !== "tagged" || to !== "pending" || corrects,
      )
    : [];
  return {
    readOnlyReason,
    update: await may("tags.update"),
    transitions,
    correct: t.status === "tagged" && corrects && edit("developers"),
  };
}
export type TagAccess = Awaited<ReturnType<typeof tagAccess>>;

/**
 * What the tag form needs, or null when the actor cannot create tags at all
 * or, given a project, in that project.
 */
export async function tagFormContext(
  actor: Actor,
  projectId: string | null = null,
  registry: Registry = appRegistry,
) {
  const grant = grantOf(actor, "tags.create", registry);
  if (!grant || !canField(actor, MODULE, "customer", "edit", registry))
    return null;
  if (projectId !== null) {
    const [p] = await db
      .select({ id: project.id })
      .from(project)
      .innerJoin(client, eq(client.id, project.clientId))
      .where(
        and(eq(project.id, projectId), openForTags(actor, grant, registry)),
      );
    if (!p) return null;
  }
  return formContext(actor, registry);
}

/** Which fields a tag form shows, with its choices. */
export async function formContext(
  actor: Actor,
  registry: Registry = appRegistry,
) {
  const edit = (group: string) =>
    canField(actor, MODULE, group, "edit", registry);
  return {
    today: companyToday(),
    applications: await tagApplications(actor, {}, registry),
    tasks: can(actor, "tasks.view", registry),
    customer: edit("customer"),
    notes: edit("notes"),
    developers: edit("developers"),
  };
}
export type TagFormContext = Awaited<ReturnType<typeof formContext>>;

/** Projects a tag can be created in now (needs `client` joined). */
const openForTags = (
  actor: Actor,
  create: Parameters<typeof creatableProjects>[1],
  registry: Registry,
) =>
  and(
    creatableProjects(actor, create, registry),
    isNull(project.archivedAt),
    isNull(client.archivedAt),
  );

// ---------------------------------------------------------------- choices

/** Applications: active ones for forms, inactive ones too for filters. */
export async function tagApplications(
  actor: Actor,
  opts: { includeInactive?: boolean } = {},
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view", registry);
  return referenceOptions(db, "zoho_application", opts);
}

/** Projects the actor may create tags in (not archived), or can see. */
export async function searchTagProjects(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "tags.view", registry);
  const f = parseInput(projectPickerSchema, input ?? {});
  const grant = authorize(
    actor,
    f.purpose === "entry" ? "tags.create" : "tags.view",
    registry,
  );
  const rows = await db
    .select({ id: project.id, code: project.code, name: project.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(
        f.purpose === "entry"
          ? openForTags(actor, grant, registry)
          : projectVisibleCondition(
              actor.userId,
              scopeSubject(actor, registry).grantScope("projects.view"),
            ),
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

/** Visible clients (clients.view), for filters. */
export async function searchTagClients(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "tags.view", registry);
  authorize(actor, "clients.view", registry);
  const f = parseInput(pickerSchema, input ?? {});
  const rows = await db
    .select({ id: client.id, code: client.code, name: client.name })
    .from(client)
    .where(
      and(
        visibleClientCondition(actor, registry),
        matches(f.q, client.name, client.code),
      ),
    )
    .orderBy(asc(client.name), asc(client.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/**
 * Employees (`user`) who are developers of a tag in scope or, with
 * Commissions Read, hold a share of one (a correction may have removed them
 * from the tag). Needs Developers Read.
 */
function developersInScope(actor: Actor, registry: Registry): SQL {
  const grant = authorize(actor, "tags.view", registry);
  assertQueryableFields(actor, MODULE, ["developers"], registry);
  const inScope = scopeWhere(actor, grant, registry) ?? sql`true`;
  const selected = sql`exists (select 1 from ${tag} inner join ${tagDeveloper} on ${tagDeveloper.tagId} = ${tag.id}
    where ${tagDeveloper.userId} = ${user.id} and ${inScope})`;
  return canField(actor, MODULE, "commissions", "read", registry)
    ? sql`(${selected} or exists (select 1 from ${tag}
        inner join ${tagCommission} on ${tagCommission.tagId} = ${tag.id}
        inner join ${tagCommissionShare} on ${tagCommissionShare.commissionId} = ${tagCommission.id}
        where ${tagCommissionShare.userId} = ${user.id} and ${inScope}))`
    : selected;
}

/** Developers of the tags the actor can see, for filters. */
export async function searchTagDevelopers(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<{ userId: string; name: string }>> {
  const condition = developersInScope(actor, registry);
  const f = parseInput(pickerSchema, input ?? {});
  const rows = await db
    .select({ userId: user.id, name: user.name })
    .from(user)
    .where(and(condition, matches(f.q, user.name)))
    .orderBy(asc(user.name), asc(user.id))
    .limit(PAGE_SIZE + 1)
    .offset((f.page - 1) * PAGE_SIZE);
  return paged(rows, f.page);
}

/**
 * Names for ids given in the URL. A record the actor cannot see has none, so
 * a typed-in id reveals nothing.
 */
export async function tagFilterLabels(
  actor: Actor,
  ids: {
    projectId?: string;
    clientId?: string;
    taskId?: string;
    developerUserId?: string;
  },
  registry: Registry = appRegistry,
) {
  authorize(actor, "tags.view", registry);
  const one = (id?: string) => (id ? [id] : []);
  const [projects, clients, tasks, developers] = await Promise.all([
    visibleProjects(db, actor, one(ids.projectId), registry),
    visibleClients(db, actor, one(ids.clientId), registry),
    visibleTasks(db, actor, one(ids.taskId), registry),
    ids.developerUserId &&
    canField(actor, MODULE, "developers", "read", registry)
      ? db
          .select({ id: user.id, name: user.name })
          .from(user)
          .where(
            and(
              eq(user.id, ids.developerUserId),
              developersInScope(actor, registry),
            ),
          )
      : [],
  ]);
  const ref = (m: Map<string, { id: string; code: string; name: string }>) => {
    const [r] = m.values();
    return r ? { id: r.id, label: `${r.code} · ${r.name}` } : null;
  };
  return {
    project: ref(projects),
    client: ref(clients),
    task: ref(tasks),
    developer: developers[0]
      ? { id: developers[0].id, label: developers[0].name }
      : null,
  };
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
