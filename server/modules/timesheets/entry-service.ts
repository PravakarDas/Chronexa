// Time entries (TS4): create, edit, void, move, read, list and warnings.
// Rules: docs/BUSINESS_RULES.md "Timesheets" (approved 2026-12-18, D1–D16).
//
// - Manual entries only: a direct duration, or one or more work sessions on
//   the work date (company timezone, Asia/Dhaka), optionally with an
//   override (sessions mode only, reason required; sessions are kept).
// - Whole minutes, 1 to 1,440 per entry; zero, negative, future work dates
//   and sessions ending in the future are refused; no past-date limit.
// - An entry's employee and project never change; its task may change
//   within the project; a move voids the entry and creates a linked
//   replacement in one transaction.
// - Eligibility (D7): active and project owner or current team member, or a
//   team assignment period covering the work date. New entries (and move
//   replacements) need an active employee; corrections of existing entries
//   do not.
// - Lifecycle (D6): archived projects and projects of archived clients are
//   read-only; completed and cancelled projects and tasks accept late time.
// - Billing (D4): see session-math.resolveBillable; writing billable
//   minutes needs timesheets.update + billing Edit.
// - Warnings (duplicate, overlap, over 24 h a day, after project closed,
//   closed task) only consider entries the actor can see and carry no
//   names, ids or counts. A duplicate needs the user's confirmation; the
//   others never block. They do not replace the database guards.
// - Idempotency: create and move carry a request id; a repeated request
//   returns the first result (same actor, same input, record still visible);
//   a reused id with different input is refused.
// - Audit: one entry per change, with minutes and ids; note, override
//   reason and void reason text never (change markers only).
//
// Lock order: repository.ts header.
import "server-only";
import { createHash } from "node:crypto";
import {
  type SQL,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { type DbExecutor, type Transaction, db } from "@/db";
import { user } from "@/db/schema";
import { instantToCompanyLocal } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { type Grant, authorize, can } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
  validation,
} from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
  canField,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { userNames } from "../projects/repository";
import { project as projectTable } from "../projects/schema";
import { task } from "../tasks/schema";
import {
  DAILY_WARNING_MINUTES,
  ENTRY_WARNINGS,
  type EntryWarning,
  TIME_ENTRY_PAGE_SIZE,
} from "./constants";
import { isRequestIdConflict, rethrowTimeError } from "./errors";
import {
  CLIENT_NOT_FOUND,
  ENTRY_NOT_FOUND,
  EMPLOYEE_NOT_FOUND,
  type EntryRecord,
  MODULE,
  PROJECT_NOT_FOUND,
  type ProjectTimeState,
  STALE_ENTRY_MESSAGE,
  TASK_NOT_FOUND,
  type TaskTimeState,
  VOIDED_MESSAGE,
  billingDefault,
  createScopeAllows,
  currentSessions,
  eligibleOn,
  entryColumns,
  findEntryInScope,
  findVisibleProject,
  isCurrentMember,
  lockEmployeeShared,
  transactionNow,
  lockProjectForTime,
  lockProjectsForTime,
  lockTasksForTime,
  visibleClients,
  visibleProjects,
  viewScopes,
  visibleTasks,
} from "./repository";
import { timeEntry, timeEntrySession } from "./schema";
import { projectVisibleCondition } from "./scope-sql";
import {
  BILLABLE_RANGE_MESSAGE,
  BILLING_DURATION_LOCKED_MESSAGE,
  BILLING_SPLIT_NEEDS_VALUE_MESSAGE,
  type BillableResolution,
  type ComputedSession,
  computeSessions,
  resolveBillable,
  sameSessions,
  toSessionInputs,
} from "./session-math";
import {
  type CreateEntryData,
  UPDATE_ENTRY_FIELDS,
  createEntrySchema,
  entryIdSchema,
  entryWarningsSchema,
  listEntriesSchema,
  moveEntrySchema,
  presentKeys,
  updateEntrySchema,
  voidEntrySchema,
} from "./validation";

// ---------------------------------------------------------------- messages

export const DUPLICATE_MESSAGE =
  "A matching entry (same employee, project, task, date and duration) already exists. Confirm to record it anyway.";
export const REQUEST_REUSED_MESSAGE =
  "This request was already used with different values. Reload the form and try again.";
export const REQUEST_DONE_MESSAGE = "This request was already completed.";
export const NOT_ELIGIBLE_MESSAGE =
  "This employee is not eligible to record time in this project on that date.";
export const INACTIVE_EMPLOYEE_MESSAGE =
  "Time can only be recorded for an active employee.";
export const FUTURE_DATE_MESSAGE = "Time cannot be recorded for a future date.";
export const EMPLOYEE_SCOPE_MESSAGE =
  "You cannot record time for this employee in this project.";
export const MOVE_SAME_PROJECT_MESSAGE =
  "Choose another project. To change the task, edit the entry instead.";
export const MOVED_REASON = "Moved to another project.";
export const NOTHING_TO_CHANGE_MESSAGE = "Nothing to change.";

const ACTIVE_CATEGORIES = new Set(["open", "on_hold"]);

// ---------------------------------------------------------------- results

export interface EntryWriteResult {
  entryId: string;
  version: number;
  warnings: EntryWarning[];
  /** True when an earlier identical request's result was returned. */
  replayed: boolean;
}

interface ComputedTime {
  mode: "duration" | "sessions";
  enteredMinutes: number | null;
  sessionsMinutes: number | null;
  overrideMinutes: number | null;
  overrideReason: string | null;
  durationMinutes: number;
}

// ---------------------------------------------------------------- helpers

/** Canonical JSON (sorted keys) for request fingerprints. */
function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

/** SHA-256 of the operation and its normalised input (idempotency). */
export function requestHash(
  operation: string,
  input: Record<string, unknown>,
): string {
  return createHash("sha256")
    .update(`${operation}:${canonical(input)}`)
    .digest("hex");
}

/** Refuses a work date after the company date of `now` (the transaction's now()). */
function assertNotFuture(workDate: string, now: Date) {
  if (workDate > instantToCompanyLocal(now).date)
    throw validation(FUTURE_DATE_MESSAGE, { field: "workDate" });
}

function billingOrThrow(r: BillableResolution): number {
  if (r.ok) return r.billableMinutes;
  switch (r.reason) {
    case "range":
      throw validation(BILLABLE_RANGE_MESSAGE, { field: "billableMinutes" });
    case "split_needs_value":
      throw validation(BILLING_SPLIT_NEEDS_VALUE_MESSAGE, {
        field: "billableMinutes",
      });
    default:
      // duration_locked: the same answer for every entry, whatever its
      // classification, so it never reveals the billing split.
      throw new AppError("FIELD_FORBIDDEN", BILLING_DURATION_LOCKED_MESSAGE, {
        field: `${MODULE}.billing`,
      });
  }
}

function sessionsOrThrow(
  workDate: string,
  inputs: readonly { start: string; end: string; fullDay?: boolean }[],
  now: Date,
): { sessions: ComputedSession[]; total: number } {
  const r = computeSessions(workDate, inputs, now);
  if (!r.ok) {
    throw validation(r.message, {
      field: "sessions",
      ...(r.index !== undefined ? { index: r.index } : {}),
    });
  }
  return { sessions: r.sessions, total: r.totalMinutes };
}

function canEditBilling(actor: Actor, registry: Registry) {
  return canField(actor, MODULE, "billing", "edit", registry);
}

/** Flat audit payload of an entry's values (no text). */
function auditValues(e: {
  userId: string;
  projectId: string;
  taskId: string | null;
  workDate: string;
  mode: string;
  enteredMinutes: number | null;
  sessionsMinutes: number | null;
  overrideMinutes: number | null;
  durationMinutes: number;
  billableMinutes: number;
}): Record<string, unknown> {
  return {
    userId: e.userId,
    projectId: e.projectId,
    taskId: e.taskId,
    workDate: e.workDate,
    mode: e.mode,
    enteredMinutes: e.enteredMinutes,
    sessionsMinutes: e.sessionsMinutes,
    overrideMinutes: e.overrideMinutes,
    durationMinutes: e.durationMinutes,
    billableMinutes: e.billableMinutes,
    nonBillableMinutes: e.durationMinutes - e.billableMinutes,
  };
}

async function insertSessions(
  tx: DbExecutor,
  entryId: string,
  userId: string,
  sessions: readonly { startedAt: Date; endedAt: Date }[],
  actorId: string,
) {
  if (sessions.length === 0) return;
  await tx.insert(timeEntrySession).values(
    sessions.map((s) => ({
      timeEntryId: entryId,
      userId,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      createdBy: actorId,
    })),
  );
}

async function supersedeSessions(
  tx: DbExecutor,
  entryId: string,
  actorId: string,
) {
  await tx
    .update(timeEntrySession)
    .set({ supersededAt: sql`now()`, supersededBy: actorId })
    .where(
      and(
        eq(timeEntrySession.timeEntryId, entryId),
        isNull(timeEntrySession.supersededAt),
      ),
    );
}

// ---------------------------------------------------------------- warnings

interface WarningInput {
  employeeId: string;
  projectId: string;
  taskId: string | null;
  workDate: string;
  durationMinutes: number;
  sessions: readonly { startedAt: Date; endedAt: Date }[] | null;
  excludeEntryId: string | null;
  project: Pick<ProjectTimeState, "closedOn">;
  taskCategory: string | null;
}

/**
 * Warnings for an entry as it would be saved. Only entries inside the
 * actor's timesheets.view scope are considered, so a warning never reveals
 * a record the actor cannot see; warnings carry codes only.
 */
async function computeWarnings(
  tx: DbExecutor,
  me: Actor,
  viewGrant: Grant,
  w: WarningInput,
  registry: Registry,
): Promise<EntryWarning[]> {
  const base = and(
    scopeWhere(me, viewGrant, registry),
    isNull(timeEntry.voidedAt),
    eq(timeEntry.userId, w.employeeId),
    w.excludeEntryId ? ne(timeEntry.id, w.excludeEntryId) : undefined,
  );
  const out: EntryWarning[] = [];
  const [dup] = await tx
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(
      and(
        base,
        eq(timeEntry.projectId, w.projectId),
        sql`${timeEntry.taskId} is not distinct from ${w.taskId}::uuid`,
        eq(timeEntry.workDate, w.workDate),
        eq(timeEntry.durationMinutes, w.durationMinutes),
      ),
    )
    .limit(1);
  if (dup) out.push(ENTRY_WARNINGS.duplicate);

  if (w.sessions && w.sessions.length > 0) {
    const overlaps = or(
      ...w.sessions.map((s) =>
        and(
          lt(timeEntrySession.startedAt, s.endedAt),
          gt(timeEntrySession.endedAt, s.startedAt),
        ),
      ),
    );
    const [ov] = await tx
      .select({ id: timeEntry.id })
      .from(timeEntry)
      .where(
        and(
          base,
          exists(
            tx
              .select({ one: sql`1` })
              .from(timeEntrySession)
              .where(
                and(
                  eq(timeEntrySession.timeEntryId, timeEntry.id),
                  isNull(timeEntrySession.supersededAt),
                  overlaps,
                ),
              ),
          ),
        ),
      )
      .limit(1);
    if (ov) out.push(ENTRY_WARNINGS.overlap);
  }

  const [day] = await tx
    .select({
      total: sql<number>`coalesce(sum(${timeEntry.durationMinutes}), 0)::int`,
    })
    .from(timeEntry)
    .where(and(base, eq(timeEntry.workDate, w.workDate)));
  if (Number(day?.total ?? 0) + w.durationMinutes > DAILY_WARNING_MINUTES) {
    out.push(ENTRY_WARNINGS.dailyOver24h);
  }
  if (w.project.closedOn !== null && w.workDate > w.project.closedOn) {
    out.push(ENTRY_WARNINGS.afterProjectClosed);
  }
  if (w.taskCategory !== null && !ACTIVE_CATEGORIES.has(w.taskCategory)) {
    out.push(ENTRY_WARNINGS.taskClosed);
  }
  return out;
}

function confirmDuplicate(warnings: EntryWarning[], confirmed: boolean) {
  if (warnings.includes(ENTRY_WARNINGS.duplicate) && !confirmed) {
    throw conflict(DUPLICATE_MESSAGE, { warnings });
  }
}

/** The state of a task for warnings, when the actor can see it. */
async function taskCategoryIfVisible(
  tx: DbExecutor,
  me: Actor,
  taskId: string | null,
  registry: Registry,
): Promise<string | null> {
  if (!taskId) return null;
  const m = await visibleTasks(tx, me, [taskId], registry);
  return m.get(taskId)?.statusCategory ?? null;
}

// ---------------------------------------------------------------- replay

/**
 * The result of an earlier request with the same id by the same actor, or
 * null. Refuses a reused id with different input, and returns nothing
 * about an entry the actor can no longer see.
 */
async function replay(
  actor: Actor,
  requestId: string,
  hash: string,
  registry: Registry,
): Promise<EntryWriteResult | null> {
  const [row] = await db
    .select({ id: timeEntry.id, requestHash: timeEntry.requestHash })
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.createdBy, actor.userId),
        eq(timeEntry.clientRequestId, requestId),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.requestHash !== hash) throw conflict(REQUEST_REUSED_MESSAGE);
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const visible = await findEntryInScope(
    db,
    actor,
    viewGrant,
    row.id,
    registry,
  );
  if (!visible) throw conflict(REQUEST_DONE_MESSAGE);
  return {
    entryId: row.id,
    version: visible.version,
    warnings: [],
    replayed: true,
  };
}

// ---------------------------------------------------------------- create

function timeFromCreate(
  data: CreateEntryData,
  now: Date,
): {
  time: ComputedTime;
  sessions: ComputedSession[] | null;
} {
  if (data.mode === "duration") {
    const minutes = data.duration!;
    return {
      time: {
        mode: "duration",
        enteredMinutes: minutes,
        sessionsMinutes: null,
        overrideMinutes: null,
        overrideReason: null,
        durationMinutes: minutes,
      },
      sessions: null,
    };
  }
  const { sessions, total } = sessionsOrThrow(
    data.workDate,
    data.sessions!,
    now,
  );
  const override = data.overrideMinutes ?? null;
  return {
    time: {
      mode: "sessions",
      enteredMinutes: null,
      sessionsMinutes: total,
      overrideMinutes: override,
      overrideReason: override === null ? null : data.overrideReason,
      durationMinutes: override ?? total,
    },
    sessions,
  };
}

/** The normalised input that the request id is bound to. */
function createFingerprint(data: CreateEntryData, employeeId: string) {
  return {
    projectId: data.projectId,
    taskId: data.taskId,
    employeeUserId: employeeId,
    workDate: data.workDate,
    mode: data.mode,
    duration: data.duration ?? null,
    sessions: data.sessions ?? null,
    overrideMinutes: data.overrideMinutes ?? null,
    overrideReason: data.overrideReason ?? null,
    billableMinutes: data.billableMinutes ?? null,
    description: data.description ?? null,
  };
}

export async function createEntry(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<EntryWriteResult> {
  authorize(actor, "timesheets.create", registry);
  const data = parseInput(createEntrySchema, input);
  const employeeId = data.employeeUserId ?? actor.userId;
  const hash = requestHash("create", createFingerprint(data, employeeId));
  const earlier = await replay(actor, data.requestId, hash, registry);
  if (earlier) return earlier;
  try {
    return await db.transaction((tx) =>
      createInTx(tx, actor, data, employeeId, hash, registry),
    );
  } catch (e) {
    if (isRequestIdConflict(e)) {
      // A concurrent identical request committed first.
      const again = await replay(actor, data.requestId, hash, registry);
      if (again) return again;
    }
    rethrowTimeError(e);
  }
}

async function createInTx(
  tx: Transaction,
  actor: Actor,
  data: CreateEntryData,
  employeeId: string,
  hash: string,
  registry: Registry,
): Promise<EntryWriteResult> {
  const me = await lockActor(tx, actor, registry);
  const createGrant = authorize(me, "timesheets.create", registry);
  const viewGrant = authorize(me, "timesheets.view", registry);
  if (typeof data.billableMinutes === "number") {
    assertWritableFields(
      me,
      MODULE,
      { billableMinutes: data.billableMinutes },
      registry,
    );
  }
  const now = await transactionNow(tx);
  assertNotFuture(data.workDate, now);
  const p = await lockProjectForTime(tx, me, data.projectId, registry);
  const tasks = await lockTasksForTime(
    tx,
    me,
    [data.taskId],
    data.taskId ? [{ taskId: data.taskId, projectId: p.id }] : [],
    registry,
  );
  const myTeam =
    employeeId !== me.userId && createGrant.scope === "assigned"
      ? await isCurrentMember(tx, p.id, me.userId)
      : false;
  if (!createScopeAllows(me, createGrant, employeeId, p, myTeam)) {
    throw forbidden(EMPLOYEE_SCOPE_MESSAGE, { field: "employeeUserId" });
  }
  const { time, sessions } = timeFromCreate(data, now);

  const status = await lockEmployeeShared(tx, employeeId);
  if (status === undefined) throw notFound(EMPLOYEE_NOT_FOUND);
  if (status !== "active") throw conflict(INACTIVE_EMPLOYEE_MESSAGE);
  if (!(await eligibleOn(tx, p, employeeId, status, data.workDate))) {
    throw conflict(NOT_ELIGIBLE_MESSAGE);
  }
  const defaultBillable = await billingDefault(tx, p.id);
  const billable = billingOrThrow(
    resolveBillable({
      requested: data.billableMinutes,
      newDuration: time.durationMinutes,
      previous: null,
      defaultBillable,
      canEditBilling: canEditBilling(me, registry),
    }),
  );

  const warnings = await computeWarnings(
    tx,
    me,
    viewGrant,
    {
      employeeId,
      projectId: p.id,
      taskId: data.taskId,
      workDate: data.workDate,
      durationMinutes: time.durationMinutes,
      sessions,
      excludeEntryId: null,
      project: p,
      taskCategory: data.taskId
        ? (tasks.get(data.taskId)?.statusCategory ?? null)
        : null,
    },
    registry,
  );
  confirmDuplicate(warnings, data.confirmDuplicate);

  const [row] = await tx
    .insert(timeEntry)
    .values({
      userId: employeeId,
      projectId: p.id,
      taskId: data.taskId,
      workDate: data.workDate,
      ...time,
      billableMinutes: billable,
      description: data.description,
      clientRequestId: data.requestId,
      requestHash: hash,
      createdBy: me.userId,
      updatedBy: me.userId,
    })
    .returning({ id: timeEntry.id, version: timeEntry.version });
  if (sessions)
    await insertSessions(tx, row.id, employeeId, sessions, me.userId);

  await writeAudit(tx, {
    actorUserId: me.userId,
    actorType: "employee",
    action: "time_entry.created",
    entityType: "time_entry",
    entityId: row.id,
    after: {
      ...auditValues({
        ...time,
        userId: employeeId,
        projectId: p.id,
        taskId: data.taskId,
        workDate: data.workDate,
        billableMinutes: billable,
      }),
      sessionCount: sessions?.length ?? 0,
      ...(time.overrideMinutes !== null ? { overrideReasonChanged: true } : {}),
      ...(data.description ? { descriptionChanged: true } : {}),
    },
    context: auditContext(me),
  });
  return { entryId: row.id, version: row.version, warnings, replayed: false };
}

// ---------------------------------------------------------------- update

export async function updateEntry(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<EntryWriteResult> {
  authorize(actor, "timesheets.update", registry);
  const data = parseInput(updateEntrySchema, input);
  const present = new Set(presentKeys(input, UPDATE_ENTRY_FIELDS));
  if (present.size === 0) throw validation(NOTHING_TO_CHANGE_MESSAGE);
  if (present.has("billableMinutes")) {
    assertWritableFields(
      actor,
      MODULE,
      { billableMinutes: data.billableMinutes },
      registry,
    );
  }
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const updateGrant = authorize(me, "timesheets.update", registry);
      const viewGrant = authorize(me, "timesheets.view", registry);
      if (present.has("billableMinutes")) {
        assertWritableFields(
          me,
          MODULE,
          { billableMinutes: data.billableMinutes },
          registry,
        );
      }
      const seen = await findEntryInScope(
        tx,
        me,
        updateGrant,
        data.entryId,
        registry,
      );
      if (!seen) throw notFound(ENTRY_NOT_FOUND);
      // Writes always need the project visible (no own-entry exception).
      const p = await lockProjectForTime(tx, me, seen.projectId, registry);
      const newTaskId = present.has("taskId") ? data.taskId : seen.taskId;
      const taskChanging = newTaskId !== seen.taskId;
      // Changing the task needs both the old and the new task visible.
      const mustSee: { taskId: string; projectId: string }[] = [];
      if (taskChanging && seen.taskId)
        mustSee.push({ taskId: seen.taskId, projectId: p.id });
      if (taskChanging && newTaskId)
        mustSee.push({ taskId: newTaskId, projectId: p.id });
      const tasks = await lockTasksForTime(
        tx,
        me,
        [seen.taskId, newTaskId],
        mustSee,
        registry,
      );

      const e = await findEntryInScope(
        tx,
        me,
        updateGrant,
        data.entryId,
        registry,
        "update",
      );
      if (!e) throw notFound(ENTRY_NOT_FOUND);
      if (e.version !== data.expectedVersion)
        throw conflict(STALE_ENTRY_MESSAGE);
      if (e.voidedAt) throw conflict(VOIDED_MESSAGE);
      if (e.taskId !== seen.taskId) throw conflict(STALE_ENTRY_MESSAGE);

      const workDate = present.has("workDate") ? data.workDate! : e.workDate;
      const dateChanging = workDate !== e.workDate;
      const now = await transactionNow(tx);
      if (dateChanging) assertNotFuture(workDate, now);

      // ---- time
      const mode = data.mode ?? e.mode;
      const old = await currentSessions(tx, e.id);
      let time: ComputedTime;
      let newSessions: ComputedSession[] | null = null; // null = keep current rows
      let supersede = false;
      if (mode === "duration") {
        if (present.has("sessions")) {
          throw validation("Sessions are only used in sessions mode.", {
            field: "sessions",
          });
        }
        if (present.has("overrideMinutes") && data.overrideMinutes !== null) {
          throw validation("An override is only used with sessions.", {
            field: "overrideMinutes",
          });
        }
        const minutes = present.has("duration")
          ? data.duration!
          : e.mode === "duration"
            ? e.enteredMinutes!
            : null;
        if (minutes === null)
          throw validation("Enter a duration.", { field: "duration" });
        time = {
          mode,
          enteredMinutes: minutes,
          sessionsMinutes: null,
          overrideMinutes: null,
          overrideReason: null,
          durationMinutes: minutes,
        };
        supersede = old.length > 0;
      } else {
        if (present.has("duration")) {
          throw validation("Enter sessions or a duration, not both.", {
            field: "duration",
          });
        }
        const typed = present.has("sessions")
          ? data.sessions!
          : e.mode === "sessions"
            ? dateChanging
              ? toSessionInputs(old)
              : null
            : undefined;
        if (typed === undefined) {
          throw validation("Add at least one work session.", {
            field: "sessions",
          });
        }
        let total = e.sessionsMinutes ?? 0;
        if (typed !== null) {
          const computed = sessionsOrThrow(workDate, typed, now);
          total = computed.total;
          if (!sameSessions(computed.sessions, old) || e.mode !== "sessions") {
            newSessions = computed.sessions;
            supersede = old.length > 0;
          }
        }
        let override = e.mode === "sessions" ? e.overrideMinutes : null;
        let reason = e.mode === "sessions" ? e.overrideReason : null;
        if (present.has("overrideMinutes")) {
          override = data.overrideMinutes ?? null;
          reason = override === null ? null : (data.overrideReason ?? null);
        } else if (
          present.has("overrideReason") &&
          data.overrideReason !== null
        ) {
          reason = data.overrideReason;
        }
        if ((override === null) !== (reason === null)) {
          throw validation(
            "An override needs a reason, and a reason needs an override.",
            {
              field: "overrideReason",
            },
          );
        }
        time = {
          mode,
          enteredMinutes: null,
          sessionsMinutes: total,
          overrideMinutes: override,
          overrideReason: reason,
          durationMinutes: override ?? total,
        };
      }

      // ---- eligibility of a corrected date (active not required)
      if (dateChanging) {
        const status = await lockEmployeeShared(tx, e.userId);
        if (status === undefined) throw notFound(EMPLOYEE_NOT_FOUND);
        if (!(await eligibleOn(tx, p, e.userId, status, workDate))) {
          throw conflict(NOT_ELIGIBLE_MESSAGE);
        }
      }

      // ---- billing
      const billable = billingOrThrow(
        resolveBillable({
          requested: present.has("billableMinutes")
            ? data.billableMinutes
            : undefined,
          newDuration: time.durationMinutes,
          previous: {
            durationMinutes: e.durationMinutes,
            billableMinutes: e.billableMinutes,
          },
          defaultBillable: true,
          canEditBilling: canEditBilling(me, registry),
        }),
      );
      const description = present.has("description")
        ? data.description
        : e.description;

      const before = auditValues(e);
      const after = auditValues({
        ...e,
        ...time,
        taskId: newTaskId,
        workDate,
        billableMinutes: billable,
      });
      const changedKeys = Object.keys(after).filter(
        (k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]),
      );
      const reasonChanged = time.overrideReason !== e.overrideReason;
      const descriptionChanged = description !== e.description;
      const sessionsChanged = newSessions !== null || supersede;
      if (
        changedKeys.length === 0 &&
        !reasonChanged &&
        !descriptionChanged &&
        !sessionsChanged
      ) {
        return {
          entryId: e.id,
          version: e.version,
          warnings: [],
          replayed: false,
        };
      }

      // ---- warnings (only when what they check changed)
      let warnings: EntryWarning[] = [];
      if (
        taskChanging ||
        dateChanging ||
        time.durationMinutes !== e.durationMinutes ||
        sessionsChanged
      ) {
        const taskCategory = newTaskId
          ? (tasks.get(newTaskId)?.statusCategory ??
            (await taskCategoryIfVisible(tx, me, newTaskId, registry)))
          : null;
        warnings = await computeWarnings(
          tx,
          me,
          viewGrant,
          {
            employeeId: e.userId,
            projectId: p.id,
            taskId: newTaskId,
            workDate,
            durationMinutes: time.durationMinutes,
            sessions: time.mode === "sessions" ? (newSessions ?? old) : null,
            excludeEntryId: e.id,
            project: p,
            taskCategory,
          },
          registry,
        );
        confirmDuplicate(warnings, data.confirmDuplicate);
      }

      const [row] = await tx
        .update(timeEntry)
        .set({
          taskId: newTaskId,
          workDate,
          ...time,
          billableMinutes: billable,
          description,
          version: e.version + 1,
          updatedBy: me.userId,
          updatedAt: sql`now()`,
        })
        .where(eq(timeEntry.id, e.id))
        .returning({ version: timeEntry.version });
      if (supersede) await supersedeSessions(tx, e.id, me.userId);
      if (newSessions)
        await insertSessions(tx, e.id, e.userId, newSessions, me.userId);

      const pick = (o: Record<string, unknown>) =>
        Object.fromEntries(changedKeys.map((k) => [k, o[k]]));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "time_entry.updated",
        entityType: "time_entry",
        entityId: e.id,
        before: { projectId: e.projectId, ...pick(before) },
        after: {
          projectId: e.projectId,
          ...pick(after),
          ...(taskChanging ? { fromTaskId: e.taskId } : {}),
          ...(sessionsChanged
            ? {
                sessionsChanged: true,
                sessionCount: (newSessions ?? []).length,
              }
            : {}),
          ...(reasonChanged ? { overrideReasonChanged: true } : {}),
          ...(descriptionChanged ? { descriptionChanged: true } : {}),
        },
        context: auditContext(me),
      });
      return { entryId: e.id, version: row.version, warnings, replayed: false };
    });
  } catch (e) {
    rethrowTimeError(e);
  }
}

// ---------------------------------------------------------------- void

export async function voidEntry(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ entryId: string; version: number }> {
  authorize(actor, "timesheets.void", registry);
  const data = parseInput(voidEntrySchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const voidGrant = authorize(me, "timesheets.void", registry);
      const seen = await findEntryInScope(
        tx,
        me,
        voidGrant,
        data.entryId,
        registry,
      );
      if (!seen) throw notFound(ENTRY_NOT_FOUND);
      const p = await lockProjectForTime(tx, me, seen.projectId, registry);
      await lockTasksForTime(tx, me, [seen.taskId], [], registry);
      const e = await findEntryInScope(
        tx,
        me,
        voidGrant,
        data.entryId,
        registry,
        "update",
      );
      if (!e) throw notFound(ENTRY_NOT_FOUND);
      if (e.version !== data.expectedVersion)
        throw conflict(STALE_ENTRY_MESSAGE);
      if (e.voidedAt) throw conflict(VOIDED_MESSAGE);
      const [row] = await tx
        .update(timeEntry)
        .set({
          voidedAt: sql`now()`,
          voidedBy: me.userId,
          voidReason: data.reason,
          version: e.version + 1,
          updatedBy: me.userId,
          updatedAt: sql`now()`,
        })
        .where(eq(timeEntry.id, e.id))
        .returning({ version: timeEntry.version });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "time_entry.voided",
        entityType: "time_entry",
        entityId: e.id,
        before: { projectId: p.id, voided: false },
        after: { ...auditValues(e), voided: true, voidReasonRecorded: true },
        context: auditContext(me),
      });
      return { entryId: e.id, version: row.version };
    });
  } catch (e) {
    rethrowTimeError(e);
  }
}

// ---------------------------------------------------------------- move

/**
 * Moves an entry to another project: in one transaction the entry is voided
 * (timesheets.void on it) and a linked replacement is created in the target
 * project (timesheets.create for its employee there), with the same date,
 * minutes, sessions (copied; the original's stay with it), override, note
 * and billable minutes (copied exactly unless someone with billing Edit
 * gives new ones). The employee must be active and eligible in the target
 * project on the work date. Any failure rolls back everything.
 */
export async function moveEntry(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<EntryWriteResult & { voidedEntryId: string }> {
  authorize(actor, "timesheets.void", registry);
  authorize(actor, "timesheets.create", registry);
  const data = parseInput(moveEntrySchema, input);
  if (typeof data.billableMinutes === "number") {
    assertWritableFields(
      actor,
      MODULE,
      { billableMinutes: data.billableMinutes },
      registry,
    );
  }
  const hash = requestHash("move", {
    entryId: data.entryId,
    expectedVersion: data.expectedVersion,
    targetProjectId: data.targetProjectId,
    targetTaskId: data.targetTaskId,
    reason: data.reason,
    billableMinutes: data.billableMinutes ?? null,
  });
  const earlier = await replay(actor, data.requestId, hash, registry);
  if (earlier) return { ...earlier, voidedEntryId: data.entryId };
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      const voidGrant = authorize(me, "timesheets.void", registry);
      const createGrant = authorize(me, "timesheets.create", registry);
      const viewGrant = authorize(me, "timesheets.view", registry);
      if (typeof data.billableMinutes === "number") {
        assertWritableFields(
          me,
          MODULE,
          { billableMinutes: data.billableMinutes },
          registry,
        );
      }
      const seen = await findEntryInScope(
        tx,
        me,
        voidGrant,
        data.entryId,
        registry,
      );
      if (!seen) throw notFound(ENTRY_NOT_FOUND);
      if (seen.projectId === data.targetProjectId) {
        throw validation(MOVE_SAME_PROJECT_MESSAGE, {
          field: "targetProjectId",
        });
      }
      const projects = await lockProjectsForTime(
        tx,
        me,
        [seen.projectId, data.targetProjectId],
        registry,
      );
      const target = projects.get(data.targetProjectId)!;
      const tasks = await lockTasksForTime(
        tx,
        me,
        [seen.taskId, data.targetTaskId],
        data.targetTaskId
          ? [{ taskId: data.targetTaskId, projectId: target.id }]
          : [],
        registry,
      );
      const e = await findEntryInScope(
        tx,
        me,
        voidGrant,
        data.entryId,
        registry,
        "update",
      );
      if (!e) throw notFound(ENTRY_NOT_FOUND);
      if (e.version !== data.expectedVersion)
        throw conflict(STALE_ENTRY_MESSAGE);
      if (e.voidedAt) throw conflict(VOIDED_MESSAGE);

      const myTeam =
        e.userId !== me.userId && createGrant.scope === "assigned"
          ? await isCurrentMember(tx, target.id, me.userId)
          : false;
      if (!createScopeAllows(me, createGrant, e.userId, target, myTeam)) {
        throw forbidden(EMPLOYEE_SCOPE_MESSAGE);
      }
      const status = await lockEmployeeShared(tx, e.userId);
      if (status === undefined) throw notFound(EMPLOYEE_NOT_FOUND);
      if (status !== "active") throw conflict(INACTIVE_EMPLOYEE_MESSAGE);
      if (!(await eligibleOn(tx, target, e.userId, status, e.workDate))) {
        throw conflict(NOT_ELIGIBLE_MESSAGE);
      }
      const billable = billingOrThrow(
        resolveBillable({
          requested: data.billableMinutes,
          newDuration: e.durationMinutes,
          previous: {
            durationMinutes: e.durationMinutes,
            billableMinutes: e.billableMinutes,
          },
          defaultBillable: true,
          canEditBilling: canEditBilling(me, registry),
        }),
      );
      const sessions = await currentSessions(tx, e.id);
      const warnings = await computeWarnings(
        tx,
        me,
        viewGrant,
        {
          employeeId: e.userId,
          projectId: target.id,
          taskId: data.targetTaskId,
          workDate: e.workDate,
          durationMinutes: e.durationMinutes,
          sessions: e.mode === "sessions" ? sessions : null,
          excludeEntryId: e.id,
          project: target,
          taskCategory: data.targetTaskId
            ? (tasks.get(data.targetTaskId)?.statusCategory ?? null)
            : null,
        },
        registry,
      );
      confirmDuplicate(warnings, data.confirmDuplicate);

      const [created] = await tx
        .insert(timeEntry)
        .values({
          userId: e.userId,
          projectId: target.id,
          taskId: data.targetTaskId,
          workDate: e.workDate,
          mode: e.mode,
          enteredMinutes: e.enteredMinutes,
          sessionsMinutes: e.sessionsMinutes,
          overrideMinutes: e.overrideMinutes,
          overrideReason: e.overrideReason,
          durationMinutes: e.durationMinutes,
          billableMinutes: billable,
          description: e.description,
          clientRequestId: data.requestId,
          requestHash: hash,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: timeEntry.id, version: timeEntry.version });
      if (e.mode === "sessions") {
        await insertSessions(tx, created.id, e.userId, sessions, me.userId);
      }
      await tx
        .update(timeEntry)
        .set({
          voidedAt: sql`now()`,
          voidedBy: me.userId,
          voidReason: data.reason ?? MOVED_REASON,
          replacedByEntryId: created.id,
          version: e.version + 1,
          updatedBy: me.userId,
          updatedAt: sql`now()`,
        })
        .where(eq(timeEntry.id, e.id));

      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "time_entry.moved",
        entityType: "time_entry",
        entityId: e.id,
        before: { projectId: e.projectId, voided: false },
        after: {
          ...auditValues(e),
          voided: true,
          voidReasonRecorded: true,
          replacedByEntryId: created.id,
        },
        context: auditContext(me),
      });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "time_entry.created",
        entityType: "time_entry",
        entityId: created.id,
        after: {
          ...auditValues({
            ...e,
            projectId: target.id,
            taskId: data.targetTaskId,
            billableMinutes: billable,
          }),
          sessionCount: e.mode === "sessions" ? sessions.length : 0,
          replacesEntryId: e.id,
          ...(e.description ? { descriptionChanged: true } : {}),
          ...(e.overrideReason ? { overrideReasonChanged: true } : {}),
        },
        context: auditContext(me),
      });
      return {
        entryId: created.id,
        version: created.version,
        warnings,
        replayed: false,
        voidedEntryId: e.id,
      };
    });
  } catch (e) {
    if (isRequestIdConflict(e)) {
      const again = await replay(actor, data.requestId, hash, registry);
      if (again) return { ...again, voidedEntryId: data.entryId };
    }
    rethrowTimeError(e);
  }
}

// ---------------------------------------------------------------- read

export interface EntryRef {
  id: string;
  code: string;
  name: string;
}

export interface TimeEntryRow {
  id: string;
  version: number;
  workDate: string;
  mode: "duration" | "sessions";
  employee: { userId: string; name: string; active: boolean };
  /** null when the viewer cannot see the project ("Restricted project"). */
  project: EntryRef | null;
  projectRestricted: boolean;
  /** null when the viewer cannot see the client (or the project). */
  client: EntryRef | null;
  /** null for project-level time or a task the viewer cannot see. */
  task: EntryRef | null;
  taskRestricted: boolean;
  durationMinutes: number;
  enteredMinutes: number | null;
  sessionsMinutes: number | null;
  overrideMinutes: number | null;
  /** Present only with billing Read. */
  billableMinutes?: number;
  nonBillableMinutes?: number;
  voided: boolean;
  voidedAt: Date | null;
  /** The replacement of a moved entry, only when the viewer can see it. */
  replacedByEntryId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TimeEntrySessionView {
  id: string;
  startedAt: Date;
  endedAt: Date;
  minutes: number;
  endsNextDay: boolean;
  supersededAt: Date | null;
}

export interface TimeEntryDetail extends TimeEntryRow {
  description: string | null;
  overrideReason: string | null;
  voidReason: string | null;
  voidedByName: string | null;
  createdByName: string | null;
  sessions: TimeEntrySessionView[];
  /** Earlier session versions (history), newest first. */
  supersededSessions: TimeEntrySessionView[];
  /** The moved entry this one replaces, only when the viewer can see it. */
  replacesEntryId: string | null;
  allowed: {
    update: boolean;
    void: boolean;
    move: boolean;
    editBilling: boolean;
    viewActivity: boolean;
  };
}

type RawEntry = EntryRecord & {
  employeeName: string | null;
  employeeStatus: string | null;
};

/** Builds rows with the viewer's reference and field visibility. */
async function toRows(
  tx: DbExecutor,
  actor: Actor,
  rows: readonly RawEntry[],
  registry: Registry,
): Promise<TimeEntryRow[]> {
  const projects = await visibleProjects(
    tx,
    actor,
    rows.map((r) => r.projectId),
    registry,
  );
  const tasks = await visibleTasks(
    tx,
    actor,
    rows.map((r) => r.taskId),
    registry,
  );
  const clients = await visibleClients(
    tx,
    actor,
    [...projects.values()].map((p) => p.clientId),
    registry,
  );
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const replacementIds = rows
    .map((r) => r.replacedByEntryId)
    .filter((x): x is string => !!x);
  const visibleReplacements = new Set(
    replacementIds.length
      ? (
          await tx
            .select({ id: timeEntry.id })
            .from(timeEntry)
            .where(
              and(
                inArray(timeEntry.id, replacementIds),
                scopeWhere(actor, viewGrant, registry),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  return rows.map((r) => {
    const p = projects.get(r.projectId);
    const t = p && r.taskId ? tasks.get(r.taskId) : undefined;
    const c = p ? clients.get(p.clientId) : undefined;
    return {
      id: r.id,
      version: r.version,
      workDate: r.workDate,
      mode: r.mode,
      employee: {
        userId: r.userId,
        name: r.employeeName ?? "",
        active: r.employeeStatus === "active",
      },
      project: p ? { id: p.id, code: p.code, name: p.name } : null,
      projectRestricted: !p,
      client: c ? { id: c.id, code: c.code, name: c.name } : null,
      task: t ? { id: t.id, code: t.code, name: t.name } : null,
      taskRestricted: r.taskId !== null && !t,
      durationMinutes: r.durationMinutes,
      enteredMinutes: r.enteredMinutes,
      sessionsMinutes: r.sessionsMinutes,
      overrideMinutes: r.overrideMinutes,
      ...(billingRead
        ? {
            billableMinutes: r.billableMinutes,
            nonBillableMinutes: r.durationMinutes - r.billableMinutes,
          }
        : {}),
      voided: r.voidedAt !== null,
      voidedAt: r.voidedAt,
      replacedByEntryId:
        r.replacedByEntryId && visibleReplacements.has(r.replacedByEntryId)
          ? r.replacedByEntryId
          : null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

const rowSelection = {
  ...entryColumns,
  employeeName: user.name,
  employeeStatus: employee.status,
};

export async function getEntry(
  actor: Actor,
  entryId: unknown,
  registry: Registry = appRegistry,
): Promise<TimeEntryDetail> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const id = parseInput(entryIdSchema, entryId);
  const [r] = await db
    .select(rowSelection)
    .from(timeEntry)
    .leftJoin(user, eq(user.id, timeEntry.userId))
    .leftJoin(employee, eq(employee.userId, timeEntry.userId))
    .where(and(eq(timeEntry.id, id), scopeWhere(actor, viewGrant, registry)))
    .limit(1);
  if (!r) throw notFound(ENTRY_NOT_FOUND);
  const [row] = await toRows(db, actor, [r], registry);
  const sessions = await db
    .select({
      id: timeEntrySession.id,
      startedAt: timeEntrySession.startedAt,
      endedAt: timeEntrySession.endedAt,
      minutes: timeEntrySession.minutes,
      supersededAt: timeEntrySession.supersededAt,
    })
    .from(timeEntrySession)
    .where(eq(timeEntrySession.timeEntryId, r.id))
    .orderBy(asc(timeEntrySession.startedAt), asc(timeEntrySession.id));
  const toView = (s: (typeof sessions)[number]): TimeEntrySessionView => ({
    id: s.id,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    minutes: s.minutes ?? 0,
    endsNextDay: false,
    supersededAt: s.supersededAt,
  });
  const [replaces] = await db
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.replacedByEntryId, r.id),
        scopeWhere(actor, viewGrant, registry),
      ),
    )
    .limit(1);
  const names = await userNames(db, [r.voidedBy, r.createdBy]);
  // Writes need the project visible and not archived; the own-entry read
  // exception never grants them.
  const project = row.project
    ? await findVisibleProject(db, actor, r.projectId, registry)
    : undefined;
  const writable =
    !!project && project.archivedAt === null && r.voidedAt === null;
  const inScope = async (key: string) => {
    if (!writable || !can(actor, key, registry)) return false;
    const g = authorize(actor, key, registry);
    return !!(await findEntryInScope(db, actor, g, r.id, registry));
  };
  const companyLocal = (at: Date) => instantToCompanyLocal(at);
  return {
    ...row,
    description: r.description,
    overrideReason: r.overrideReason,
    voidReason: r.voidReason,
    voidedByName: r.voidedBy ? (names.get(r.voidedBy) ?? null) : null,
    createdByName: r.createdBy ? (names.get(r.createdBy) ?? null) : null,
    sessions: sessions
      .filter((s) => s.supersededAt === null)
      .map((s) => ({
        ...toView(s),
        endsNextDay: companyLocal(s.endedAt).date !== r.workDate,
      })),
    supersededSessions: sessions
      .filter((s) => s.supersededAt !== null)
      .map((s) => ({
        ...toView(s),
        endsNextDay:
          companyLocal(s.endedAt).date !== companyLocal(s.startedAt).date,
      }))
      .reverse(),
    replacesEntryId: replaces?.id ?? null,
    allowed: {
      update: await inScope("timesheets.update"),
      void: await inScope("timesheets.void"),
      move:
        (await inScope("timesheets.void")) &&
        can(actor, "timesheets.create", registry),
      editBilling: writable && canEditBilling(actor, registry),
      viewActivity: await (async () => {
        if (!can(actor, "timesheets.view_activity", registry)) return false;
        const g = authorize(actor, "timesheets.view_activity", registry);
        return !!(await findEntryInScope(db, actor, g, r.id, registry));
      })(),
    },
  };
}

// ---------------------------------------------------------------- list

export interface EntryTotals {
  entries: number;
  durationMinutes: number;
  /** Present only with billing Read. */
  billableMinutes?: number;
  nonBillableMinutes?: number;
}

export interface EntryList {
  rows: TimeEntryRow[];
  total: number;
  page: number;
  pageSize: number;
  /** Totals of the filtered, not voided entries the viewer can see. */
  totals: EntryTotals;
  scope: string | null;
}

/**
 * Ids of a visible task and its subtasks reached through visible tasks only:
 * a hidden subtask cuts the chain (as in the roll-ups), so the filter never
 * reveals where a hidden task sits.
 */
async function visibleSubtreeIds(
  tx: DbExecutor,
  actor: Actor,
  taskId: string,
  registry: Registry,
): Promise<string[]> {
  const result = await tx.execute<{ id: string; parent: string | null }>(sql`
    with recursive down(id, parent, depth) as (
      select ${task.id}, null::uuid, 0 from ${task} where ${task.id} = ${taskId}
      union all
      select c.id, c.parent_task_id, down.depth + 1 from ${task} c join down on c.parent_task_id = down.id
       where down.depth < 11
    )
    select id, parent from down order by depth`);
  const visible = await visibleTasks(
    tx,
    actor,
    result.rows.map((r) => r.id),
    registry,
  );
  const kept = new Set([taskId]);
  for (const r of result.rows) {
    if (r.parent && kept.has(r.parent) && visible.has(r.id)) kept.add(r.id);
  }
  return [...kept];
}

export async function listEntries(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<EntryList> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const f = parseInput(listEntriesSchema, input);
  const conds: (SQL | undefined)[] = [scopeWhere(actor, viewGrant, registry)];
  if (f.from) conds.push(gte(timeEntry.workDate, f.from));
  if (f.to) conds.push(lte(timeEntry.workDate, f.to));
  if (f.mine) conds.push(eq(timeEntry.userId, actor.userId));
  if (f.employeeUserId) conds.push(eq(timeEntry.userId, f.employeeUserId));
  if (f.projectId) {
    // Only a visible project can be a filter (no probing of hidden ids).
    const p = await findVisibleProject(db, actor, f.projectId, registry);
    if (!p) throw notFound(PROJECT_NOT_FOUND);
    conds.push(eq(timeEntry.projectId, f.projectId));
  }
  if (f.taskId) {
    const visible = await visibleTasks(db, actor, [f.taskId], registry);
    if (!visible.has(f.taskId)) throw notFound(TASK_NOT_FOUND);
    if (f.includeSubtasks) {
      const ids = await visibleSubtreeIds(db, actor, f.taskId, registry);
      conds.push(inArray(timeEntry.taskId, ids));
    } else {
      conds.push(eq(timeEntry.taskId, f.taskId));
    }
  }
  if (f.clientId) {
    // Only a visible client can be a filter, and it matches entries of its
    // visible projects only: an entry of a hidden project is never tied to
    // a client by filtering.
    const visible = await visibleClients(db, actor, [f.clientId], registry);
    if (!visible.has(f.clientId)) throw notFound(CLIENT_NOT_FOUND);
    conds.push(
      inArray(
        timeEntry.projectId,
        db
          .select({ id: projectTable.id })
          .from(projectTable)
          .where(
            and(
              eq(projectTable.clientId, f.clientId),
              projectVisibleCondition(
                actor.userId,
                viewScopes(actor, registry).projects,
              ),
            ),
          ),
      ),
    );
  }
  if (f.mode !== "any") conds.push(eq(timeEntry.mode, f.mode));
  if (f.billing !== "any") {
    assertQueryableFields(actor, MODULE, ["billableMinutes"], registry);
    conds.push(
      f.billing === "billable"
        ? sql`${timeEntry.billableMinutes} = ${timeEntry.durationMinutes}`
        : f.billing === "non_billable"
          ? eq(timeEntry.billableMinutes, 0)
          : sql`${timeEntry.billableMinutes} > 0 and ${timeEntry.billableMinutes} < ${timeEntry.durationMinutes}`,
    );
  }
  const voidCond =
    f.voided === "exclude"
      ? isNull(timeEntry.voidedAt)
      : f.voided === "only"
        ? isNotNull(timeEntry.voidedAt)
        : undefined;
  const where = and(...conds, voidCond);

  const dir = f.dir === "asc" ? asc : desc;
  const order =
    f.sort === "duration"
      ? [dir(timeEntry.durationMinutes), desc(timeEntry.workDate)]
      : f.sort === "employee"
        ? [dir(user.name), desc(timeEntry.workDate)]
        : f.sort === "createdAt"
          ? [dir(timeEntry.createdAt)]
          : [dir(timeEntry.workDate), dir(timeEntry.createdAt)];

  const [{ total }] = await db
    .select({ total: count() })
    .from(timeEntry)
    .where(where);
  const raw = await db
    .select(rowSelection)
    .from(timeEntry)
    .leftJoin(user, eq(user.id, timeEntry.userId))
    .leftJoin(employee, eq(employee.userId, timeEntry.userId))
    .where(where)
    .orderBy(...order, asc(timeEntry.id))
    .limit(TIME_ENTRY_PAGE_SIZE)
    .offset((f.page - 1) * TIME_ENTRY_PAGE_SIZE);
  const [sum] = await db
    .select({
      entries: sql<number>`count(*)::int`,
      duration: sql<number>`coalesce(sum(${timeEntry.durationMinutes}), 0)::int`,
      billable: sql<number>`coalesce(sum(${timeEntry.billableMinutes}), 0)::int`,
    })
    .from(timeEntry)
    .where(and(...conds, isNull(timeEntry.voidedAt)));
  const billingRead = canField(actor, MODULE, "billing", "read", registry);
  return {
    rows: await toRows(db, actor, raw, registry),
    total: Number(total),
    page: f.page,
    pageSize: TIME_ENTRY_PAGE_SIZE,
    totals: {
      entries: Number(sum.entries),
      durationMinutes: Number(sum.duration),
      ...(billingRead
        ? {
            billableMinutes: Number(sum.billable),
            nonBillableMinutes: Number(sum.duration) - Number(sum.billable),
          }
        : {}),
    },
    scope: viewGrant.scope,
  };
}

// ---------------------------------------------------------------- preview

/**
 * Warnings for an entry the user is about to save (form preview). Needs
 * timesheets.view; considers only entries the actor can see; reveals no
 * names, ids or counts. The project (and task) must be visible.
 */
export async function entryWarnings(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<EntryWarning[]> {
  const viewGrant = authorize(actor, "timesheets.view", registry);
  const data = parseInput(entryWarningsSchema, input);
  const p = await findVisibleProject(db, actor, data.projectId, registry);
  if (!p) throw notFound(PROJECT_NOT_FOUND);
  let taskCategory: string | null = null;
  if (data.taskId) {
    const t = await visibleTasks(db, actor, [data.taskId], registry);
    const ref = t.get(data.taskId);
    if (!ref || ref.projectId !== p.id) throw notFound(TASK_NOT_FOUND);
    taskCategory = ref.statusCategory;
  }
  let excludeEntryId: string | null = null;
  if (data.entryId) {
    const e = await findEntryInScope(
      db,
      actor,
      viewGrant,
      data.entryId,
      registry,
    );
    if (!e) throw notFound(ENTRY_NOT_FOUND);
    excludeEntryId = e.id;
  }
  let sessions: ComputedSession[] | null = null;
  if (data.sessions && data.sessions.length > 0) {
    const r = computeSessions(data.workDate, data.sessions, new Date());
    if (r.ok) sessions = r.sessions;
  }
  return computeWarnings(
    db,
    actor,
    viewGrant,
    {
      employeeId: data.employeeUserId ?? actor.userId,
      projectId: p.id,
      taskId: data.taskId,
      workDate: data.workDate,
      durationMinutes: data.durationMinutes,
      sessions,
      excludeEntryId,
      project: p,
      taskCategory,
    },
    registry,
  );
}

export type { ProjectTimeState, TaskTimeState };
