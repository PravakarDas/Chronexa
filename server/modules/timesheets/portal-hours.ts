// Billable time for the client portal: sums only, never an entry, employee,
// note, date, actual or planned value. A portal client is not an employee, so
// no staff permission applies here and none is changed: the caller
// (server/modules/portal/query-service.ts) has already checked the session,
// the module switches and the client's projects and tasks. Staff figures stay
// behind billing Read in report-service.ts.
import "server-only";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { type TreeNode, ZERO, rollUpActual } from "./rollup";
import { timeEntry } from "./schema";

const billable = sql<number>`coalesce(sum(${timeEntry.billableMinutes}), 0)::int`;

/**
 * Billable minutes of whole projects: project-level time and the time of
 * every task, internal ones included (owner decision). Voided time is out.
 */
export async function portalProjectMinutes(
  exec: DbExecutor,
  projectIds: string[],
): Promise<Map<string, number>> {
  if (projectIds.length === 0) return new Map();
  const rows = await exec
    .select({ id: timeEntry.projectId, minutes: billable })
    .from(timeEntry)
    .where(
      and(inArray(timeEntry.projectId, projectIds), isNull(timeEntry.voidedAt)),
    )
    .groupBy(timeEntry.projectId);
  return new Map(rows.map((r) => [r.id, r.minutes]));
}

/**
 * Billable minutes per given task: its own time and that of its given
 * subtasks. Pass only the tasks the client sees; time of any other task is
 * not read and is in no figure here.
 */
export async function portalTaskMinutes(
  exec: DbExecutor,
  projectId: string,
  tasks: readonly TreeNode[],
): Promise<Map<string, number>> {
  if (tasks.length === 0) return new Map();
  const rows = await exec
    .select({ id: timeEntry.taskId, minutes: billable })
    .from(timeEntry)
    .where(
      and(
        eq(timeEntry.projectId, projectId),
        inArray(
          timeEntry.taskId,
          tasks.map((t) => t.id),
        ),
        isNull(timeEntry.voidedAt),
      ),
    )
    .groupBy(timeEntry.taskId);
  const rolled = rollUpActual(
    tasks,
    new Map(rows.map((r) => [r.id, { ...ZERO, billableMinutes: r.minutes }])),
  );
  return new Map(
    [...rolled.tasks].map(([id, t]) => [id, t.subtree.billableMinutes]),
  );
}
