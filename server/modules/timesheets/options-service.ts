// Options for the time entry form (TS4 backend for TS6): projects the actor
// can record time in, the visible tasks of a chosen project, the employees
// the actor may record time for there, and what the actor may do with
// billing. Pickers expose ids, codes and names only. Every choice is
// checked again by the services under lock.
import "server-only";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import {
  COMPANY_WEEK_START_DAY,
  companyTimeZone,
  companyToday,
  weekStartOf,
} from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { appRegistry, type Registry } from "@/server/core/registry";
import { parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { project, projectAssignment } from "../projects/schema";
import { task } from "../tasks/schema";
import { DEFAULT_BILLABLE, MAX_ENTRY_MINUTES } from "./constants";
import {
  MODULE,
  findVisibleProject,
  isCurrentMember,
  viewScopes,
} from "./repository";
import { projectTimeSetting } from "./schema";
import { projectVisibleCondition, taskVisibleCondition } from "./scope-sql";
import { entryOptionsSchema } from "./validation";

export const OPTION_LIMIT = 500;
export const TASK_OPTION_LIMIT = 1000;

export interface EntryFormOptions {
  today: string;
  weekStart: string;
  weekStartDay: number;
  timeZone: string;
  maxEntryMinutes: number;
  projects: { id: string; code: string; name: string }[];
  projectsLimited: boolean;
  /** Visible tasks of the chosen project; parentTaskId only when visible. */
  tasks: {
    id: string;
    code: string;
    name: string;
    parentTaskId: string | null;
    statusCategory: string;
  }[];
  tasksLimited: boolean;
  /** Employees the actor may record time for in the chosen project. */
  employees: { userId: string; name: string }[];
  billing: {
    canEdit: boolean;
    /** The project's default (billing Read only). */
    defaultBillable?: boolean;
  };
  tasksAvailable: boolean;
}

export async function timeEntryFormOptions(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<EntryFormOptions> {
  const createGrant = authorize(actor, "timesheets.create", registry);
  const f = parseInput(entryOptionsSchema, input);
  const scopes = viewScopes(actor, registry);
  const today = companyToday();

  // Projects: visible, not archived, client not archived.
  const projectRows = await db
    .select({ id: project.id, code: project.code, name: project.name })
    .from(project)
    .innerJoin(client, eq(client.id, project.clientId))
    .where(
      and(
        projectVisibleCondition(actor.userId, scopes.projects),
        isNull(project.archivedAt),
        isNull(client.archivedAt),
      ),
    )
    .orderBy(asc(project.name), asc(project.id))
    .limit(OPTION_LIMIT + 1);

  const out: EntryFormOptions = {
    today,
    weekStart: weekStartOf(today),
    weekStartDay: COMPANY_WEEK_START_DAY,
    timeZone: companyTimeZone(),
    maxEntryMinutes: MAX_ENTRY_MINUTES,
    projects: projectRows.slice(0, OPTION_LIMIT),
    projectsLimited: projectRows.length > OPTION_LIMIT,
    tasks: [],
    tasksLimited: false,
    employees: [],
    billing: { canEdit: canField(actor, MODULE, "billing", "edit", registry) },
    tasksAvailable: scopes.tasks !== null,
  };
  if (!f.projectId) return out;
  const p = await findVisibleProject(db, actor, f.projectId, registry);
  if (!p) return out;

  if (canField(actor, MODULE, "billing", "read", registry)) {
    const [s] = await db
      .select({ billable: projectTimeSetting.billableByDefault })
      .from(projectTimeSetting)
      .where(eq(projectTimeSetting.projectId, p.id));
    out.billing.defaultBillable = s?.billable ?? DEFAULT_BILLABLE;
  }

  if (scopes.tasks !== null) {
    const rows = await db
      .select({
        id: task.id,
        code: task.code,
        name: task.name,
        parentTaskId: task.parentTaskId,
        statusCategory: task.statusCategory,
      })
      .from(task)
      .where(
        and(
          eq(task.projectId, p.id),
          taskVisibleCondition(actor.userId, scopes.tasks, scopes.projects),
        ),
      )
      .orderBy(asc(task.sortOrder), asc(task.createdAt), asc(task.id))
      .limit(TASK_OPTION_LIMIT + 1);
    const shown = rows.slice(0, TASK_OPTION_LIMIT);
    const ids = new Set(shown.map((t) => t.id));
    out.tasks = shown.map((t) => ({
      ...t,
      parentTaskId:
        t.parentTaskId && ids.has(t.parentTaskId) ? t.parentTaskId : null,
    }));
    out.tasksLimited = rows.length > TASK_OPTION_LIMIT;
  }

  // Employees: yourself always (the services check eligibility); others
  // only with create at Assigned (your projects) or All: active employees
  // who are the owner or current team members, or whose assignment period
  // covers the chosen date.
  const mayOthers =
    createGrant.scope === "all" ||
    (createGrant.scope === "assigned" &&
      (p.ownerUserId === actor.userId ||
        (await isCurrentMember(db, p.id, actor.userId))));
  if (mayOthers) {
    const tz = companyTimeZone();
    const date = f.workDate ?? today;
    const rows = await db
      .selectDistinct({ userId: employee.userId, name: user.name })
      .from(employee)
      .innerJoin(user, eq(user.id, employee.userId))
      .leftJoin(
        projectAssignment,
        and(
          eq(projectAssignment.projectId, p.id),
          eq(projectAssignment.userId, employee.userId),
        ),
      )
      .where(
        and(
          eq(employee.status, "active"),
          or(
            eq(employee.userId, p.ownerUserId),
            // A current team member.
            and(
              sql`${projectAssignment.id} is not null`,
              isNull(projectAssignment.removedAt),
            ),
            // A past assignment period covering the date.
            sql`(${projectAssignment.assignedAt} at time zone ${tz})::date <= ${date}::date
              and (${projectAssignment.removedAt} at time zone ${tz})::date >= ${date}::date`,
          ),
        ),
      )
      .orderBy(asc(user.name), asc(employee.userId))
      .limit(OPTION_LIMIT);
    out.employees = rows;
  } else {
    const [me] = await db
      .select({ userId: user.id, name: user.name })
      .from(user)
      .where(inArray(user.id, [actor.userId]));
    if (me) out.employees = [me];
  }
  return out;
}
