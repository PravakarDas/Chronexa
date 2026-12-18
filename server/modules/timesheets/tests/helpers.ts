// Shared setup for the timesheet tests (TS2–TS5). Synthetic data only: no
// real names, clients or customer data. Database-level helpers (plain SQL,
// transactions, races) come from the Tasks helpers.
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { db, pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { createEntry } from "@/server/modules/timesheets/entry-service";
import {
  timeEntry,
  timeEntrySession,
} from "@/server/modules/timesheets/schema";
import { employeeWith, makeClient } from "../../clients/tests/helpers";
import {
  FULL,
  makeProject,
  withProjectScope,
} from "../../projects/tests/helpers";
import type { Sql } from "../../tasks/tests/helpers";
import { TASKS_ALL, onTeam, tasksAt } from "../../tasks/tests/service-helpers";

export {
  employeeWith,
  makeClient,
  makeProject,
  onTeam,
  tasksAt,
  withProjectScope,
};

type Grants = ReadonlyArray<readonly [string, Scope | null]>;

/** Every timesheet action, scoped ones at `scope`; no field groups. */
export function timeAt(scope: Scope): Grants {
  return [
    ["timesheets.view", scope],
    ["timesheets.create", scope],
    ["timesheets.update", scope],
    ["timesheets.void", scope],
    ["timesheets.view_activity", scope],
    ["timesheets.plan_hours", null],
    ["timesheets.view_reports", null],
  ];
}

export const TIME_ALL: Grants = timeAt("all");

export const BILLING_READ: Grants = [["timesheets.fields.billing.read", null]];
export const BILLING_EDIT: Grants = [["timesheets.fields.billing.edit", null]];
export const CLIENT_HOURS_EDIT: Grants = [
  ["timesheets.fields.client_hours.edit", null],
];
export const CLIENT_HOURS_READ: Grants = [
  ["timesheets.fields.client_hours.read", null],
];
export const ESTIMATES_EDIT: Grants = [
  ["timesheets.fields.estimates.edit", null],
];
export const ESTIMATES_READ: Grants = [
  ["timesheets.fields.estimates.read", null],
];
export const ALL_FIELDS_EDIT: Grants = [
  ...BILLING_EDIT,
  ...CLIENT_HOURS_EDIT,
  ...ESTIMATES_EDIT,
];

/** Projects, clients and tasks at All, every timesheet action and field. */
export const TIME_BOSS: Grants = [
  ...FULL,
  ...TASKS_ALL,
  ...TIME_ALL,
  ...ALL_FIELDS_EDIT,
];

/** A plain employee: sees their own projects (Assigned) and own time only. */
export const SELF_SERVICE: Grants = [
  ["projects.view", "assigned"],
  ["tasks.view", "assigned"],
  ["timesheets.view", "own"],
  ["timesheets.create", "own"],
  ["timesheets.update", "own"],
  ["timesheets.void", "own"],
];

/** Today and earlier dates in the company timezone. */
export const today = () => companyToday();
export const daysAgo = (n: number) => addDays(companyToday(), -n);

/** A boss, a client and an open project owned by the boss. */
export async function timeWorld() {
  const boss = await employeeWith(TIME_BOSS, "Time Boss");
  const { projectId, clientId } = await makeProject(boss.actor);
  return { boss, projectId, clientId };
}

/** An employee with `grants`, on the team of `projectId`. */
export async function teamMember(
  projectId: string,
  grants: Grants,
  name = "Team Member",
) {
  const e = await employeeWith(grants, name);
  await onTeam(projectId, e.user.id);
  return e;
}

export interface EntryOpts {
  taskId?: string | null;
  workDate?: string;
  minutes?: number;
  billable?: number;
  employeeUserId?: string;
  requestId?: string;
  description?: string;
  confirmDuplicate?: boolean;
}

/** Records a duration entry through the service. */
export async function recordTime(
  actor: Actor,
  projectId: string,
  o: EntryOpts = {},
) {
  return createEntry(actor, {
    requestId: o.requestId ?? randomUUID(),
    projectId,
    taskId: o.taskId ?? null,
    employeeUserId: o.employeeUserId ?? null,
    workDate: o.workDate ?? daysAgo(1),
    mode: "duration",
    duration: o.minutes ?? 60,
    ...(o.billable !== undefined ? { billableMinutes: o.billable } : {}),
    description: o.description,
    confirmDuplicate: o.confirmDuplicate ?? true,
  });
}

/** Records a sessions entry through the service. */
export async function recordSessions(
  actor: Actor,
  projectId: string,
  sessions: { start: string; end: string; fullDay?: boolean }[],
  o: EntryOpts = {},
) {
  return createEntry(actor, {
    requestId: o.requestId ?? randomUUID(),
    projectId,
    taskId: o.taskId ?? null,
    employeeUserId: o.employeeUserId ?? null,
    workDate: o.workDate ?? daysAgo(1),
    mode: "sessions",
    sessions,
    confirmDuplicate: o.confirmDuplicate ?? true,
  });
}

/** Inserts a duration entry with plain SQL (database rule tests). */
export async function insertEntry(
  c: Sql,
  o: {
    userId: string;
    projectId: string;
    taskId?: string | null;
    workDate?: string;
    minutes?: number;
    billable?: number;
    createdBy?: string;
  },
): Promise<string> {
  const minutes = o.minutes ?? 60;
  const { rows } = await c.query<{ id: string }>(
    `insert into time_entry (user_id, project_id, task_id, work_date, mode, entered_minutes,
                             duration_minutes, billable_minutes, client_request_id, request_hash,
                             created_by, updated_by)
     values ($1, $2, $3, $4, 'duration', $5, $5, $6, gen_random_uuid(), repeat('a', 64), $7, $7)
     returning id`,
    [
      o.userId,
      o.projectId,
      o.taskId ?? null,
      o.workDate ?? daysAgo(1),
      minutes,
      o.billable ?? minutes,
      o.createdBy ?? o.userId,
    ],
  );
  return rows[0].id;
}

/**
 * Inserts a sessions entry with plain SQL: the entry and its sessions in
 * one transaction (the session total is checked at commit). Sessions are
 * [start, end] instants.
 */
export async function insertSessionsEntry(
  c: Sql,
  o: {
    userId: string;
    projectId: string;
    workDate: string;
    sessions: [string, string][];
  },
): Promise<string> {
  // Rounded only so that a deliberately malformed session (seconds) reaches
  // the session constraint instead of failing on the integer column.
  const minutes = Math.round(
    o.sessions.reduce(
      (s, [a, b]) => s + (Date.parse(b) - Date.parse(a)) / 60_000,
      0,
    ),
  );
  const { rows } = await c.query<{ id: string }>(
    `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes,
                             duration_minutes, billable_minutes, client_request_id, request_hash,
                             created_by, updated_by)
     values ($1, $2, $3, 'sessions', $4, $4, $4, gen_random_uuid(), repeat('a', 64), $1, $1)
     returning id`,
    [o.userId, o.projectId, o.workDate, minutes],
  );
  for (const [a, b] of o.sessions) {
    await c.query(
      `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
       values ($1, $2, $3, $4, $2)`,
      [rows[0].id, o.userId, a, b],
    );
  }
  return rows[0].id;
}

/** UTC instant of a Dhaka wall-clock time (UTC+6, no DST). */
export function dhaka(date: string, time: string): string {
  return new Date(Date.parse(`${date}T${time}:00+06:00`)).toISOString();
}

export async function entryRow(id: string) {
  const [r] = await db.select().from(timeEntry).where(eq(timeEntry.id, id));
  return r;
}

export async function currentSessionRows(entryId: string) {
  return db
    .select()
    .from(timeEntrySession)
    .where(
      and(
        eq(timeEntrySession.timeEntryId, entryId),
        isNull(timeEntrySession.supersededAt),
      ),
    )
    .orderBy(asc(timeEntrySession.startedAt));
}

export async function countEntries(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "select count(*)::int as n from time_entry",
  );
  return rows[0].n;
}
