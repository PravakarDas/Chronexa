// Form context and searchable, paginated pickers for the timesheet pages
// (TS6). Pickers return ids, codes and names of records the actor can see,
// one page at a time (PICKER_PAGE_SIZE, `hasMore` instead of a total), so
// no record is out of reach and nothing hidden is counted. Every choice is
// checked again by the services under lock.
import "server-only";
import {
  type SQL,
  and,
  asc,
  eq,
  exists,
  ilike,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import {
  COMPANY_WEEK_START_DAY,
  companyTimeZone,
  companyToday,
  weekStartOf,
} from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import { notFound } from "@/server/core/authz/errors";
import { canField } from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { visibleClientCondition } from "../projects/repository";
import { project, projectAssignment } from "../projects/schema";
import { task } from "../tasks/schema";
import {
  DEFAULT_BILLABLE,
  MAX_ENTRY_MINUTES,
  PICKER_PAGE_SIZE,
} from "./constants";
import {
  MODULE,
  PROJECT_NOT_FOUND,
  findVisibleProject,
  isCurrentMember,
  viewScopes,
  visibleClients,
  visibleProjects,
  visibleTasks,
} from "./repository";
import { projectTimeSetting, timeEntry } from "./schema";
import { projectVisibleCondition, taskVisibleCondition } from "./scope-sql";
import {
  clientPickerSchema,
  employeePickerSchema,
  entryContextSchema,
  projectPickerSchema,
  taskPickerSchema,
} from "./validation";

export interface PickerPage<T> {
  rows: T[];
  page: number;
  hasMore: boolean;
}

export interface PickerRef {
  id: string;
  code: string;
  name: string;
}

export interface TaskPickerRow extends PickerRef {
  statusCategory: string;
}

export interface EmployeePickerRow {
  userId: string;
  name: string;
  active: boolean;
}

function escapeLike(s: string) {
  return `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

/** Fetches one row more than a page to know whether another page exists. */
function paged<T>(rows: T[], page: number): PickerPage<T> {
  return {
    rows: rows.slice(0, PICKER_PAGE_SIZE),
    page,
    hasMore: rows.length > PICKER_PAGE_SIZE,
  };
}
const offsetOf = (page: number) => (page - 1) * PICKER_PAGE_SIZE;

// ---------------------------------------------------------------- form context

export interface EntryFormContext {
  today: string;
  weekStart: string;
  weekStartDay: number;
  timeZone: string;
  maxEntryMinutes: number;
  me: { userId: string; name: string };
  billing: {
    canEdit: boolean;
    /** The chosen project's default (billing Read only). */
    defaultBillable?: boolean;
  };
  tasksAvailable: boolean;
  /** The actor may record time for other employees in the chosen project. */
  recordForOthers: boolean;
}

export async function timeEntryFormContext(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<EntryFormContext> {
  authorize(actor, "timesheets.view", registry);
  const f = parseInput(entryContextSchema, input);
  const today = companyToday();
  const out: EntryFormContext = {
    today,
    weekStart: weekStartOf(today),
    weekStartDay: COMPANY_WEEK_START_DAY,
    timeZone: companyTimeZone(),
    maxEntryMinutes: MAX_ENTRY_MINUTES,
    me: { userId: actor.userId, name: actor.name },
    billing: { canEdit: canField(actor, MODULE, "billing", "edit", registry) },
    tasksAvailable: viewScopes(actor, registry).tasks !== null,
    recordForOthers: false,
  };
  if (!f.projectId) return out;
  const p = await findVisibleProject(db, actor, f.projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  if (canField(actor, MODULE, "billing", "read", registry)) {
    const [s] = await db
      .select({ billable: projectTimeSetting.billableByDefault })
      .from(projectTimeSetting)
      .where(eq(projectTimeSetting.projectId, p.id));
    out.billing.defaultBillable = s?.billable ?? DEFAULT_BILLABLE;
  }
  out.recordForOthers = await mayRecordForOthers(actor, p, registry);
  return out;
}

/** create at All, or at Assigned in a project the actor owns or is on. */
async function mayRecordForOthers(
  actor: Actor,
  p: { id: string; ownerUserId: string },
  registry: Registry,
): Promise<boolean> {
  const g = grantOf(actor, "timesheets.create", registry);
  if (!g) return false;
  if (g.scope === "all") return true;
  if (g.scope !== "assigned") return false;
  return (
    p.ownerUserId === actor.userId ||
    (await isCurrentMember(db, p.id, actor.userId))
  );
}

// ---------------------------------------------------------------- projects

export async function searchTimeProjects(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "timesheets.view", registry);
  const f = parseInput(projectPickerSchema, input);
  const { projects } = viewScopes(actor, registry);
  const term = f.q ? escapeLike(f.q) : null;
  const rows = await db
    .select({ id: project.id, code: project.code, name: project.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(
        projectVisibleCondition(actor.userId, projects),
        f.purpose === "entry" ? isNull(project.archivedAt) : undefined,
        f.purpose === "entry" ? isNull(client.archivedAt) : undefined,
        term
          ? or(ilike(project.name, term), ilike(project.code, term))
          : undefined,
      ),
    )
    .orderBy(asc(project.name), asc(project.id))
    .limit(PICKER_PAGE_SIZE + 1)
    .offset(offsetOf(f.page));
  return paged(rows, f.page);
}

// ---------------------------------------------------------------- tasks

/** Visible tasks of one visible project (none without task access). */
export async function searchTimeTasks(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<TaskPickerRow>> {
  authorize(actor, "timesheets.view", registry);
  const f = parseInput(taskPickerSchema, input);
  const p = await findVisibleProject(db, actor, f.projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  const scopes = viewScopes(actor, registry);
  if (scopes.tasks === null) return { rows: [], page: f.page, hasMore: false };
  const term = f.q ? escapeLike(f.q) : null;
  const rows = await db
    .select({
      id: task.id,
      code: task.code,
      name: task.name,
      statusCategory: task.statusCategory,
    })
    .from(task)
    .where(
      and(
        eq(task.projectId, p.id),
        taskVisibleCondition(actor.userId, scopes.tasks, scopes.projects),
        term ? or(ilike(task.name, term), ilike(task.code, term)) : undefined,
      ),
    )
    .orderBy(asc(task.name), asc(task.id))
    .limit(PICKER_PAGE_SIZE + 1)
    .offset(offsetOf(f.page));
  return paged(rows, f.page);
}

// ---------------------------------------------------------------- employees

/**
 * entry: yourself always (the services check eligibility); others only with
 * create at Assigned (your projects) or All: active employees who are the
 * owner or current team members, or whose assignment period covers the
 * work date. filter: employees with at least one entry inside the actor's
 * timesheets.view scope.
 */
export async function searchTimeEmployees(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<PickerPage<EmployeePickerRow>> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const f = parseInput(employeePickerSchema, input);
  const term = f.q ? ilike(user.name, escapeLike(f.q)) : undefined;
  const select = {
    userId: user.id,
    name: user.name,
    active: sql<boolean>`coalesce(${employee.status} = 'active', false)`,
  };
  let where: SQL | undefined;
  if (f.purpose === "filter") {
    where = and(
      term,
      exists(
        db
          .select({ one: sql`1` })
          .from(timeEntry)
          .where(
            and(
              eq(timeEntry.userId, user.id),
              scopeWhere(actor, viewGrant, registry),
            ),
          ),
      ),
    );
  } else {
    authorize(actor, "timesheets.create", registry);
    const p = f.projectId
      ? await findVisibleProject(db, actor, f.projectId, registry)
      : undefined;
    if (!p) throw notFound(PROJECT_NOT_FOUND);
    if (!(await mayRecordForOthers(actor, p, registry))) {
      where = and(term, eq(user.id, actor.userId));
    } else {
      const tz = companyTimeZone();
      const date = f.workDate ?? companyToday();
      where = and(
        term,
        or(
          eq(user.id, actor.userId),
          and(
            eq(employee.status, "active"),
            or(
              eq(employee.userId, p.ownerUserId),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(projectAssignment)
                  .where(
                    and(
                      eq(projectAssignment.projectId, p.id),
                      eq(projectAssignment.userId, user.id),
                      or(
                        // A current team member.
                        isNull(projectAssignment.removedAt),
                        // A past assignment period covering the date.
                        sql`(${projectAssignment.assignedAt} at time zone ${tz})::date <= ${date}::date
                          and (${projectAssignment.removedAt} at time zone ${tz})::date >= ${date}::date`,
                      ),
                    ),
                  ),
              ),
            ),
          ),
        ),
      );
    }
  }
  const rows = await db
    .select(select)
    .from(user)
    .innerJoin(employee, eq(employee.userId, user.id))
    .where(where)
    .orderBy(asc(user.name), asc(user.id))
    .limit(PICKER_PAGE_SIZE + 1)
    .offset(offsetOf(f.page));
  return paged(rows, f.page);
}

// ---------------------------------------------------------------- clients

/** Visible clients (clients.view), for the entry list filter. */
export async function searchTimeClients(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<PickerPage<PickerRef>> {
  authorize(actor, "timesheets.view", registry);
  const f = parseInput(clientPickerSchema, input);
  if (!can(actor, "clients.view", registry)) {
    return { rows: [], page: f.page, hasMore: false };
  }
  const term = f.q ? escapeLike(f.q) : null;
  const rows = await db
    .select({ id: client.id, code: client.code, name: client.name })
    .from(client)
    .where(
      and(
        visibleClientCondition(actor, registry),
        term
          ? or(ilike(client.name, term), ilike(client.code, term))
          : undefined,
      ),
    )
    .orderBy(asc(client.name), asc(client.id))
    .limit(PICKER_PAGE_SIZE + 1)
    .offset(offsetOf(f.page));
  return paged(rows, f.page);
}

// ---------------------------------------------------------------- filter labels

export interface FilterLabels {
  employee: string | null;
  client: string | null;
  project: string | null;
  task: string | null;
  /** The project of the task (visible task only). */
  taskProjectId: string | null;
}

/**
 * Labels of the ids in a list's URL filters, each only when the actor could
 * have chosen it in the matching picker (purpose "filter"); otherwise null,
 * and the page drops that filter. An id typed into the URL never reveals a
 * name the actor cannot see.
 */
export async function timeFilterLabels(
  actor: Actor,
  ids: {
    employeeUserId?: string;
    clientId?: string;
    projectId?: string;
    taskId?: string;
  },
  registry: Registry = appRegistry,
): Promise<FilterLabels> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const out: FilterLabels = {
    employee: null,
    client: null,
    project: null,
    task: null,
    taskProjectId: null,
  };
  if (ids.employeeUserId) {
    const [u] = await db
      .select({ name: user.name })
      .from(user)
      .where(
        and(
          eq(user.id, ids.employeeUserId),
          exists(
            db
              .select({ one: sql`1` })
              .from(timeEntry)
              .where(
                and(
                  eq(timeEntry.userId, user.id),
                  scopeWhere(actor, viewGrant, registry),
                ),
              ),
          ),
        ),
      );
    out.employee = u?.name ?? null;
  }
  if (ids.clientId) {
    const c = await visibleClients(db, actor, [ids.clientId], registry);
    const r = c.get(ids.clientId);
    out.client = r ? `${r.code} · ${r.name}` : null;
  }
  if (ids.projectId) {
    const p = await visibleProjects(db, actor, [ids.projectId], registry);
    const r = p.get(ids.projectId);
    out.project = r ? `${r.code} · ${r.name}` : null;
  }
  if (ids.taskId) {
    const t = await visibleTasks(db, actor, [ids.taskId], registry);
    const r = t.get(ids.taskId);
    out.task = r ? `${r.code} · ${r.name}` : null;
    out.taskProjectId = r?.projectId ?? null;
  }
  return out;
}
