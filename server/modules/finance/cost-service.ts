// Developer cost snapshots (FN6, decisions D20–D21).
//
// Timesheets never writes costs. An authorised user synchronises them:
// every not voided time entry without a snapshot for its CURRENT version
// gets one. Nothing else adds or changes a snapshot, so a new salary never
// changes recorded costs; that needs an explicit recalculation.
//
// Basis of a new snapshot (synchronisation):
//   1. the salary period of the entry's latest snapshot, or of the entry it
//      was moved from, while the work date is the same and the period is
//      still active;
//   2. else the employee's active period in force on the work date;
//   3. else none: the cost is unknown (a snapshot without a value), never 0.
// Recalculation uses only 2 and 3 and supersedes what differs.
//
// How each Timesheets change shows up: create, late entry, time recorded
// before Finance or while it was disabled → missing; any edit (duration,
// sessions, override, date, task) → new version, so stale; void → no longer
// counted; move → the original is voided, the replacement is missing until
// synchronised and keeps the basis.
//
// The database computes the cost with the expression its guard checks
// (0014), so both always agree. READ COMMITTED, no savepoints.
//
// Lock order: lockActor → (recalculation: clients, projects FOR SHARE) →
// time entries FOR SHARE (recalculation: FOR NO KEY UPDATE) → employees FOR
// SHARE → insert/update. Entries are
// locked before employees, as Timesheets does; salary writes hold the
// employee row, so a salary correction is seen whole. Not deadlock-free: a
// deadlock rolls one side back whole as a retryable conflict.
import "server-only";
import { randomUUID } from "node:crypto";
import { type SQL, and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { daysBetween } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { notFound, validation } from "@/server/core/authz/errors";
import {
  assertQueryableFields,
  assertWritableFields,
} from "@/server/core/authz/fields";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { employee } from "../access/schema";
import { client } from "../clients/schema";
import { project } from "../projects/schema";
import {
  type FinanceTimeRow,
  timeQuantitiesForFinance,
} from "../timesheets/public-api";
import { timeEntry } from "../timesheets/schema";
import type { CostSum } from "./calc";
import {
  COST_RECALCULATION_MAX_ENTRIES,
  COST_SYNC_PAGES,
  REPORT_MAX_DAYS,
} from "./constants";
import { rethrowFinanceError } from "./errors";
import { MODULE } from "./repository";
import { assertAllEmployees } from "./salary-service";
import {
  employeeCostRate,
  financeCostRecalculation,
  timeEntryCost,
} from "./schema";
import { recalculateCostsSchema, syncCostsSchema } from "./validation";

const CHUNK = 1000;

function assertCanCost(actor: Actor, registry: Registry) {
  authorize(actor, "finance.recalculate_costs", registry);
  assertWritableFields(actor, MODULE, { labourCostUsd: true }, registry);
}

/**
 * The rows whose project is inside the actor's finance.view scope
 * (Timesheets has already limited them to visible projects).
 */
async function inFinanceScope(
  tx: DbExecutor,
  me: Actor,
  rows: readonly FinanceTimeRow[],
  registry: Registry,
): Promise<FinanceTimeRow[]> {
  const where = scopeWhere(
    me,
    authorize(me, "finance.view", registry),
    registry,
  );
  if (where === undefined || rows.length === 0) return [...rows];
  const ids = [...new Set(rows.map((r) => r.projectId))];
  const visible = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(inArray(project.id, ids), where));
  const allowed = new Set(visible.map((p) => p.id));
  return rows.filter((r) => allowed.has(r.projectId));
}

/** The active salary period in force on the entry's work date, or null. */
const periodInForce = sql`(select r.id from ${employeeCostRate} r
  where r.user_id = ${timeEntry.userId} and r.voided_at is null
    and r.effective_from <= ${timeEntry.workDate}
  order by r.effective_from desc limit 1)`;

/** The current snapshot of the entry's current version. */
const currentSnapshot = and(
  eq(timeEntryCost.timeEntryId, timeEntry.id),
  eq(timeEntryCost.entryVersion, timeEntry.version),
  isNull(timeEntryCost.supersededAt),
)!;

/**
 * Locks the entries (id order), then their employees. What is read after
 * this is stable until commit: entry versions and salary periods.
 */
async function lockEntries(
  tx: DbExecutor,
  ids: readonly string[],
  /** Recalculations take the stronger lock, so they run one by one. */
  strength: "share" | "no key update",
) {
  if (ids.length === 0) return;
  const rows = await tx
    .select({ userId: timeEntry.userId })
    .from(timeEntry)
    .where(inArray(timeEntry.id, [...ids]))
    .orderBy(asc(timeEntry.id))
    .for(strength);
  const users = [...new Set(rows.map((r) => r.userId))];
  if (users.length === 0) return;
  await tx
    .select({ userId: employee.userId })
    .from(employee)
    .where(inArray(employee.userId, users))
    .orderBy(asc(employee.userId))
    .for("share");
}

/**
 * Adds the missing snapshots of the (locked) entries. Returns how many were
 * added and how many of them are unknown. A concurrent synchronisation of
 * the same entry is skipped (one current snapshot per version).
 */
async function insertSnapshots(
  tx: DbExecutor,
  me: Actor,
  ids: readonly string[],
  recalculationId: string | null,
): Promise<{ added: number; unknown: number }> {
  if (ids.length === 0) return { added: 0, unknown: 0 };
  const chosen = inArray(timeEntry.id, [...ids]);
  // `line`: the entry and the entries it was moved from, nearest first.
  const basis =
    recalculationId === null
      ? sql`coalesce((
          select k.id from prev join ${employeeCostRate} k on k.id = prev.cost_rate_id
           where prev.entry_id = ${timeEntry.id} and prev.work_date = ${timeEntry.workDate}
             and k.user_id = ${timeEntry.userId} and k.voided_at is null
        ), ${periodInForce})`
      : periodInForce;
  const res = await tx.execute<{ known: boolean }>(sql`
    with recursive line(entry_id, source_id, depth) as (
      select ${timeEntry.id}, ${timeEntry.id}, 0 from ${timeEntry} where ${chosen}
      union all
      select l.entry_id, p.id, l.depth + 1
        from line l join ${timeEntry} p on p.replaced_by_entry_id = l.source_id
    ), prev as (
      select distinct on (l.entry_id) l.entry_id, s.cost_rate_id, s.work_date
        from line l join ${timeEntryCost} s on s.time_entry_id = l.source_id
       where s.superseded_at is null
       order by l.entry_id, l.depth, s.entry_version desc
    ), basis as (
      select ${timeEntry.id} as entry_id, ${basis} as rate_id
        from ${timeEntry}
       where ${chosen} and ${timeEntry.voidedAt} is null
         and not exists (select 1 from ${timeEntryCost} where ${currentSnapshot})
    )
    insert into ${timeEntryCost} (time_entry_id, entry_version, user_id, project_id, task_id,
      work_date, duration_minutes, cost_rate_id, cost_usd, recalculation_id, created_by)
    select e.id, e.version, e.user_id, e.project_id, e.task_id, e.work_date, e.duration_minutes, r.id,
           round(e.duration_minutes * r.monthly_salary * r.usd_rate / r.monthly_minutes, 10),
           ${recalculationId}::uuid, ${me.userId}::uuid
      from basis b
      join ${timeEntry} e on e.id = b.entry_id
      left join ${employeeCostRate} r on r.id = b.rate_id
    on conflict do nothing
    returning cost_rate_id is not null as known`);
  return {
    added: res.rows.length,
    unknown: res.rows.filter((r) => !r.known).length,
  };
}

/**
 * Adds missing cost snapshots of one project or a date range. Repeatable:
 * entries that have their snapshot are left alone. One transaction per page
 * of entries, so a failure keeps the finished pages and the same request
 * continues from there; `nextAfter` is set when more pages remain.
 * Archived projects and projects of archived clients are read-only (D17):
 * left as they are and reported by `skippedArchived`, as in a recalculation.
 * `complete`: no project concerned is outside the actor's scope.
 * Audit: one summary event per page that added something, in the page's own
 * transaction (so a later failure leaves no unrecorded change); the pages of
 * one request share the entity id. Counts only, never a value.
 */
export async function syncCosts(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  added: number;
  unknown: number;
  complete: boolean;
  skippedArchived: boolean;
  nextAfter: string | null;
}> {
  assertCanCost(actor, registry);
  const f = parseInput(syncCostsSchema, input);
  const out = {
    added: 0,
    unknown: 0,
    complete: true,
    skippedArchived: false,
    nextAfter: f.after as string | null,
  };
  const syncId = randomUUID();
  try {
    for (let i = 0; i < COST_SYNC_PAGES; i += 1) {
      const page = await db.transaction(async (tx) => {
        const me = await lockActor(tx, actor, registry);
        assertCanCost(me, registry);
        const p = await timeQuantitiesForFinance(
          me,
          { ...f, after: out.nextAfter },
          registry,
          tx,
        );
        const rows = await inFinanceScope(tx, me, p.rows, registry);
        const projectIds = [...new Set(rows.map((r) => r.projectId))];
        const writable = await lockWritableProjects(tx, projectIds);
        const ids = rows
          .filter((r) => writable.has(r.projectId))
          .map((r) => r.entryId);
        await lockEntries(tx, ids, "share");
        const done = await insertSnapshots(tx, me, ids, null);
        if (done.added > 0) {
          await writeAudit(tx, {
            actorUserId: me.userId,
            actorType: "employee",
            action: "finance.costs_synchronised",
            entityType: "finance_cost_sync",
            entityId: syncId,
            after: {
              projectId: f.projectId,
              fromDate: f.from,
              toDate: f.to,
              snapshotsAdded: done.added,
              snapshotsUnknown: done.unknown,
            },
            context: auditContext(me),
          });
        }
        return {
          ...done,
          complete: p.complete && rows.length === p.rows.length,
          skippedArchived: writable.size < projectIds.length,
          nextAfter: p.nextAfter,
        };
      });
      out.added += page.added;
      out.unknown += page.unknown;
      out.complete &&= page.complete;
      out.skippedArchived ||= page.skippedArchived;
      out.nextAfter = page.nextAfter;
      if (!page.nextAfter) break;
    }
    return out;
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** Every entry of the range the actor may use (inside `tx`). */
async function entriesInRange(
  tx: DbExecutor,
  me: Actor,
  range: { from: string; to: string },
  employeeUserId: string | null,
  registry: Registry,
) {
  const rows: FinanceTimeRow[] = [];
  let after: string | null = null;
  let complete = true;
  do {
    const page: Awaited<ReturnType<typeof timeQuantitiesForFinance>> =
      await timeQuantitiesForFinance(me, { ...range, after }, registry, tx);
    const allowed = await inFinanceScope(tx, me, page.rows, registry);
    complete &&= page.complete && allowed.length === page.rows.length;
    rows.push(
      ...allowed.filter(
        (r) => employeeUserId === null || r.userId === employeeUserId,
      ),
    );
    if (rows.length > COST_RECALCULATION_MAX_ENTRIES) {
      throw validation("Too much time for one recalculation.", {
        issues: [{ path: "to", message: "Choose a shorter date range." }],
      });
    }
    after = page.nextAfter;
  } while (after);
  return { rows, complete };
}

/**
 * Re-costs the time of a date range with the salary periods active now
 * (D20): explicit, with a reason, audited, one transaction. Supersedes
 * snapshots with another basis and adds missing ones; when nothing
 * differs, nothing is written, so a repeated request is harmless. Archived
 * projects and projects of archived clients are read-only: left as they
 * are and reported by `skippedArchived`. Choosing one employee needs
 * Salary Read (the result would tell about that employee's salary).
 */
export async function recalculateCosts(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{
  recalculationId: string | null;
  changed: number;
  complete: boolean;
  skippedArchived: boolean;
}> {
  assertCanCost(actor, registry);
  const data = parseInput(recalculateCostsSchema, input);
  if (
    data.to < data.from ||
    daysBetween(data.from, data.to) >= REPORT_MAX_DAYS
  ) {
    const message = `Choose a range of at most ${REPORT_MAX_DAYS} days.`;
    throw validation(message, { issues: [{ path: "to", message }] });
  }
  const assertEmployeeAccess = (a: Actor) => {
    if (!data.employeeUserId) return;
    assertQueryableFields(a, MODULE, ["employeeUserId"], registry);
    assertAllEmployees(a, registry);
  };
  assertEmployeeAccess(actor);
  try {
    return await db.transaction(async (tx) => {
      const me = await lockActor(tx, actor, registry);
      assertCanCost(me, registry);
      assertEmployeeAccess(me);
      if (data.employeeUserId) {
        const [e] = await tx
          .select({ userId: employee.userId })
          .from(employee)
          .where(eq(employee.userId, data.employeeUserId));
        if (!e) throw notFound("Employee not found.");
      }
      const { rows, complete } = await entriesInRange(
        tx,
        me,
        { from: data.from, to: data.to },
        data.employeeUserId,
        registry,
      );
      const none = { recalculationId: null, changed: 0, complete };
      if (rows.length === 0) return { ...none, skippedArchived: false };

      const projectIds = [...new Set(rows.map((r) => r.projectId))];
      const writable = await lockWritableProjects(tx, projectIds);
      const skippedArchived = projectIds.some((id) => !writable.has(id));
      const ids = rows
        .filter((r) => writable.has(r.projectId))
        .map((r) => r.entryId)
        .sort();
      const chunks: string[][] = [];
      for (let i = 0; i < ids.length; i += CHUNK)
        chunks.push(ids.slice(i, i + CHUNK));
      await lockEntries(tx, ids, "no key update");

      let changes = false;
      for (const c of chunks) changes ||= await needsRecalculation(tx, c);
      if (!changes) return { ...none, skippedArchived };

      const [rec] = await tx
        .insert(financeCostRecalculation)
        .values({
          userId: data.employeeUserId,
          fromDate: data.from,
          toDate: data.to,
          reason: data.reason,
          createdBy: me.userId,
        })
        .returning({ id: financeCostRecalculation.id });
      let changed = 0;
      for (const c of chunks) {
        await tx.execute(sql`
          update ${timeEntryCost}
             set superseded_at = now(), superseded_by_recalculation_id = ${rec.id}::uuid
            from ${timeEntry}
           where ${currentSnapshot} and ${inArray(timeEntry.id, c)} and ${otherBasis}`);
        changed += (await insertSnapshots(tx, me, c, rec.id)).added;
      }
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "finance.costs_recalculated",
        entityType: "finance_cost_recalculation",
        entityId: rec.id,
        after: {
          employeeUserId: data.employeeUserId,
          fromDate: data.from,
          toDate: data.to,
          reasonGiven: true,
        },
        context: auditContext(me),
      });
      return { recalculationId: rec.id, changed, complete, skippedArchived };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

/** A not voided entry whose snapshot does not use the period in force now. */
const otherBasis = sql`${timeEntry.voidedAt} is null
  and ${timeEntryCost.costRateId} is distinct from ${periodInForce}`;

async function needsRecalculation(tx: DbExecutor, ids: readonly string[]) {
  const [r] = await tx
    .select({ id: timeEntry.id })
    .from(timeEntry)
    .leftJoin(timeEntryCost, currentSnapshot)
    .where(
      and(
        inArray(timeEntry.id, [...ids]),
        isNull(timeEntry.voidedAt),
        sql`(${timeEntryCost.id} is null or ${otherBasis})`,
      ),
    )
    .limit(1);
  return !!r;
}

/** Locks clients, then projects (id order); returns the writable projects. */
async function lockWritableProjects(tx: DbExecutor, ids: readonly string[]) {
  if (ids.length === 0) return new Set<string>();
  const clients = await tx
    .select({ id: client.id, archivedAt: client.archivedAt })
    .from(client)
    .where(
      sql`${client.id} in (select client_id from ${project} where ${inArray(project.id, [...ids])})`,
    )
    .orderBy(asc(client.id))
    .for("share");
  const active = new Set(clients.filter((c) => !c.archivedAt).map((c) => c.id));
  const projects = await tx
    .select({
      id: project.id,
      clientId: project.clientId,
      archivedAt: project.archivedAt,
    })
    .from(project)
    .where(inArray(project.id, [...ids]))
    .orderBy(asc(project.id))
    .for("share");
  return new Set(
    projects
      .filter((p) => !p.archivedAt && active.has(p.clientId))
      .map((p) => p.id),
  );
}

// ---------------------------------------------------------------- totals

/**
 * Costs of not voided time per `key` (an expression on time_entry, project
 * or client), each entry once, with what is missing. Only the snapshot of
 * an entry's current version counts. The caller has checked
 * financeTimeAccess and puts the record scope in `where`.
 */
export async function costSums(
  exec: DbExecutor,
  key: SQL,
  where: SQL | undefined,
): Promise<Map<string | null, CostSum>> {
  const none = sql`${timeEntryCost.id} is null`;
  const older = sql`exists (select 1 from ${timeEntryCost} o where o.time_entry_id = ${timeEntry.id})`;
  const rows = await exec
    .select({
      key: sql<string | null>`${key}`,
      known: sql<string>`coalesce(sum(${timeEntryCost.costUsd}), 0)::text`,
      missing: sql<boolean>`bool_or(${none} and not ${older})`,
      stale: sql<boolean>`bool_or(${none} and ${older})`,
      unknown: sql<boolean>`bool_or(${timeEntryCost.id} is not null and ${timeEntryCost.costUsd} is null)`,
    })
    .from(timeEntry)
    .innerJoin(project, eq(project.id, timeEntry.projectId))
    .innerJoin(client, eq(client.id, project.clientId))
    .leftJoin(timeEntryCost, currentSnapshot)
    .where(and(isNull(timeEntry.voidedAt), where))
    .groupBy(key);
  return new Map(rows.map(({ key: k, ...sum }) => [k, sum satisfies CostSum]));
}
