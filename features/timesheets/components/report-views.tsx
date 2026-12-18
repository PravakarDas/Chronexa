// Server-rendered report tables. They show exactly what the report service
// returned for this viewer: billing columns only when billing figures are
// present, planned values only for readable hour types, and hidden
// projects and tasks only as one "restricted" line without names.
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { EmployeeTotals, PlannedSummary, ProjectTimeSummary, TaskTimeSummary, TimeTotals } from "@/server/modules/timesheets/report-service";
import type { PlannedResult } from "@/server/modules/timesheets/rollup";
import { RESTRICTED_PROJECT, refLabel } from "../lib/labels";
import { dayLabel, formatMinutes, hours } from "../lib/time";

const PLANNED_LABELS = {
  proposedMinutes: "Proposed",
  approvedMinutes: "Approved",
  estimatedMinutes: "Estimated",
} as const;
type PlannedKey = keyof typeof PLANNED_LABELS;
const PLANNED_KEYS: readonly PlannedKey[] = ["proposedMinutes", "approvedMinutes", "estimatedMinutes"];

/** Billing figures were sent (billing Read). */
export const hasBilling = (t: TimeTotals) => t.billableMinutes !== undefined;

function TotalCells({ t, billing }: { t: TimeTotals; billing: boolean }) {
  return (
    <>
      <TableCell className="text-right tabular-nums">{hours(t.durationMinutes)}</TableCell>
      {billing && <TableCell className="text-right tabular-nums">{hours(t.billableMinutes ?? 0)}</TableCell>}
      {billing && <TableCell className="text-right tabular-nums">{hours(t.nonBillableMinutes ?? 0)}</TableCell>}
    </>
  );
}
function TotalHeads({ billing, label = "Actual" }: { billing: boolean; label?: string }) {
  return (
    <>
      <TableHead className="text-right">{label}</TableHead>
      {billing && <TableHead className="text-right">Billable</TableHead>}
      {billing && <TableHead className="text-right">Non-billable</TableHead>}
    </>
  );
}

/** Complete vs partial: a partial figure never claims to be the whole. */
export function CompletenessNotice({ complete, what = "these figures" }: { complete: boolean; what?: string }) {
  if (complete) return null;
  return (
    <p role="note" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
      <Badge variant="outline" className="mr-2">
        Partial
      </Badge>
      {`Your access does not cover every time entry, so ${what} include only the entries you can see.`}
    </p>
  );
}

/** Planned minutes: "Not set" (missing) is different from 0:00 (zero). */
export function PlannedValue({ r }: { r: PlannedResult | { minutes: number | null; partial: boolean } }) {
  if (r.minutes === null) return <span className="text-muted-foreground">Not set</span>;
  return (
    <span className="tabular-nums">
      {hours(r.minutes)}
      {r.partial && (
        <Badge variant="outline" className="ml-1 font-normal">
          partial
        </Badge>
      )}
    </span>
  );
}

/** Actual − planned; null when nothing is planned. */
export function Variance({ minutes }: { minutes: number | null | undefined }) {
  if (minutes === undefined) return null;
  if (minutes === null) return <span className="text-muted-foreground">—</span>;
  return <span className="tabular-nums">{`${minutes > 0 ? "+" : ""}${formatMinutes(minutes)} h`}</span>;
}

export function DaysTable({ days, total }: { days: (TimeTotals & { date: string })[]; total: TimeTotals }) {
  const billing = hasBilling(total);
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Day</TableHead>
            <TotalHeads billing={billing} />
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.map((d) => (
            <TableRow key={d.date}>
              <TableCell>{dayLabel(d.date)}</TableCell>
              <TotalCells t={d} billing={billing} />
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>Total</TableCell>
            <TotalCells t={total} billing={billing} />
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}

export function ProjectBucketsTable({
  projects,
}: {
  projects: (TimeTotals & { project: { id: string; code: string; name: string } | null })[];
}) {
  const billing = projects.some(hasBilling);
  if (projects.length === 0) return <p className="text-sm text-muted-foreground">No time recorded.</p>;
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Project</TableHead>
            <TotalHeads billing={billing} />
          </TableRow>
        </TableHeader>
        <TableBody>
          {projects.map((p) => (
            <TableRow key={p.project?.id ?? "restricted"}>
              <TableCell className={p.project ? undefined : "italic text-muted-foreground"}>
                {p.project ? refLabel(p.project) : RESTRICTED_PROJECT}
              </TableCell>
              <TotalCells t={p} billing={billing} />
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function EmployeesTable({ employees, total }: { employees: EmployeeTotals[]; total: TimeTotals }) {
  const billing = hasBilling(total);
  if (employees.length === 0) return <p className="text-sm text-muted-foreground">No time recorded in this range.</p>;
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Employee</TableHead>
            <TotalHeads billing={billing} />
          </TableRow>
        </TableHeader>
        <TableBody>
          {employees.map((e) => (
            <TableRow key={e.userId}>
              <TableCell>{e.name}</TableCell>
              <TotalCells t={e} billing={billing} />
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>Total</TableCell>
            <TotalCells t={total} billing={billing} />
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}

export function TeamTable({
  dates,
  employees,
}: {
  dates: string[];
  employees: { userId: string; name: string; days: TimeTotals[]; total: TimeTotals }[];
}) {
  if (employees.length === 0) return <p className="text-sm text-muted-foreground">No time recorded this week.</p>;
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Employee</TableHead>
            {dates.map((d) => (
              <TableHead key={d} className="text-right">
                {dayLabel(d)}
              </TableHead>
            ))}
            <TableHead className="text-right">Total</TableHead>
            {hasBilling(employees[0].total) && <TableHead className="text-right">Billable</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {employees.map((e) => (
            <TableRow key={e.userId}>
              <TableCell>{e.name}</TableCell>
              {e.days.map((t, i) => (
                <TableCell key={dates[i]} className="text-right tabular-nums">
                  {t.durationMinutes ? formatMinutes(t.durationMinutes) : "—"}
                </TableCell>
              ))}
              <TableCell className="text-right font-medium tabular-nums">{hours(e.total.durationMinutes)}</TableCell>
              {hasBilling(e.total) && (
                <TableCell className="text-right tabular-nums">{hours(e.total.billableMinutes ?? 0)}</TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** Planned vs actual of a project (only the readable hour types). */
export function PlannedVsActual({
  planned,
  actualMinutes,
  estimateVariance,
  complete,
}: {
  planned: PlannedSummary;
  actualMinutes: number;
  estimateVariance?: number | null;
  /** The actual total covers every entry; otherwise no difference is shown. */
  complete: boolean;
}) {
  const keys = PLANNED_KEYS.filter((k) => planned[k] !== undefined);
  if (keys.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <caption className="sr-only">Planned hours compared with actual time</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Hours</TableHead>
            <TableHead className="text-right">Project value</TableHead>
            <TableHead className="text-right">Sum of tasks</TableHead>
            <TableHead className="text-right">Effective</TableHead>
            <TableHead className="text-right">Actual − effective</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {keys.map((k) => {
            const p = planned[k];
            if (!p) return null;
            const diff =
              k === "estimatedMinutes" && estimateVariance !== undefined
                ? estimateVariance
                : p.effective.minutes === null
                  ? null
                  : actualMinutes - p.effective.minutes;
            return (
              <TableRow key={k}>
                <TableCell>
                  {PLANNED_LABELS[k]}
                  {p.mismatch && (
                    <Badge variant="outline" className="ml-2 font-normal">
                      differs from tasks
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <PlannedValue r={{ minutes: p.project, partial: false }} />
                </TableCell>
                <TableCell className="text-right">
                  <PlannedValue r={p.tasksTotal} />
                </TableCell>
                <TableCell className="text-right">
                  <PlannedValue r={p.effective} />
                </TableCell>
                <TableCell className="text-right">
                  <Variance minutes={p.effective.partial || !complete ? null : diff} />
                  {(p.effective.partial || !complete) && (
                    <span className="sr-only">Not compared: a figure is partial.</span>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

export function ProjectSummaryView({ s, entriesHref }: { s: ProjectTimeSummary; entriesHref?: string }) {
  const billing = hasBilling(s.total);
  const plannedKeys = PLANNED_KEYS.filter((k) => s.planned[k] !== undefined);
  return (
    <div className="space-y-4">
      <CompletenessNotice complete={s.complete} what="the project's totals" />
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Actual" value={hours(s.total.durationMinutes)} />
        {billing && <Stat label="Billable" value={hours(s.total.billableMinutes ?? 0)} />}
        {billing && <Stat label="Non-billable" value={hours(s.total.nonBillableMinutes ?? 0)} />}
        <Stat label="Project-level (no task)" value={hours(s.projectLevel.durationMinutes)} />
        {s.restrictedTasks.durationMinutes > 0 && (
          <Stat label="On tasks you cannot see" value={hours(s.restrictedTasks.durationMinutes)} />
        )}
      </dl>
      <PlannedVsActual
        planned={s.planned}
        actualMinutes={s.total.durationMinutes}
        estimateVariance={s.estimateVariance}
        complete={s.complete}
      />
      {s.tasksAvailable ? (
        <section aria-labelledby="ts-task-lines" className="space-y-2">
          <h3 id="ts-task-lines" className="text-sm font-medium">
            Tasks
          </h3>
          {!s.allTasksVisible && (
            <p className="text-xs text-muted-foreground">
              Only the tasks you can see are listed; their roll-ups include only visible subtasks. Time on other
              tasks is counted in the total as “on tasks you cannot see”.
            </p>
          )}
          {s.tasks.length === 0 ? (
            <p className="text-sm text-muted-foreground">No tasks.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Task</TableHead>
                    <TableHead className="text-right">Own</TableHead>
                    <TotalHeads billing={billing} label="With subtasks" />
                    {plannedKeys.map((k) => (
                      <TableHead key={k} className="text-right">
                        {PLANNED_LABELS[k]}
                      </TableHead>
                    ))}
                    {s.estimateVariance !== undefined && <TableHead className="text-right">Actual − estimate</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {s.tasks.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell className={t.parentTaskId ? "pl-6" : undefined}>{refLabel(t)}</TableCell>
                      <TableCell className="text-right tabular-nums">{hours(t.own.durationMinutes)}</TableCell>
                      <TotalCells t={t.subtree} billing={billing} />
                      {plannedKeys.map((k) => {
                        const r = t.planned[k];
                        return (
                          <TableCell key={k} className="text-right">
                            {r ? <PlannedValue r={r} /> : "—"}
                          </TableCell>
                        );
                      })}
                      {s.estimateVariance !== undefined && (
                        <TableCell className="text-right">
                          <Variance minutes={s.complete ? (t.estimateVariance ?? null) : null} />
                        </TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      ) : (
        <p className="text-sm text-muted-foreground">Task figures are not available (Tasks is off or not visible to you).</p>
      )}
      <section aria-labelledby="ts-emp-lines" className="space-y-2">
        <h3 id="ts-emp-lines" className="text-sm font-medium">
          By employee
        </h3>
        <EmployeesTable employees={s.employees} total={s.total} />
      </section>
      {entriesHref && (
        <Link href={entriesHref} className="text-sm underline">
          Open the entries of this project
        </Link>
      )}
    </div>
  );
}

export function TaskSummaryView({ s }: { s: TaskTimeSummary }) {
  const billing = hasBilling(s.subtree);
  const keys = PLANNED_KEYS.filter((k) => s.planned[k] !== undefined);
  return (
    <div className="space-y-4">
      <CompletenessNotice complete={s.complete} what="the task's totals" />
      {!s.allTasksVisible && (
        <p className="text-xs text-muted-foreground">Roll-ups include only the subtasks you can see.</p>
      )}
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="This task" value={hours(s.own.durationMinutes)} />
        <Stat label="With subtasks" value={hours(s.subtree.durationMinutes)} />
        {billing && <Stat label="Billable (with subtasks)" value={hours(s.subtree.billableMinutes ?? 0)} />}
        {billing && <Stat label="Non-billable (with subtasks)" value={hours(s.subtree.nonBillableMinutes ?? 0)} />}
      </dl>
      {keys.length > 0 && (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <caption className="sr-only">Planned hours of the task</caption>
            <TableHeader>
              <TableRow>
                <TableHead>Hours</TableHead>
                <TableHead className="text-right">This task</TableHead>
                <TableHead className="text-right">Rolled up</TableHead>
                <TableHead className="text-right">Actual − rolled up</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => {
                const p = s.planned[k];
                if (!p) return null;
                const diff =
                  k === "estimatedMinutes" && s.estimateVariance !== undefined
                    ? s.estimateVariance
                    : p.rolledUp.minutes === null
                      ? null
                      : s.subtree.durationMinutes - p.rolledUp.minutes;
                return (
                  <TableRow key={k}>
                    <TableCell>{PLANNED_LABELS[k]}</TableCell>
                    <TableCell className="text-right">
                      <PlannedValue r={{ minutes: p.own, partial: false }} />
                    </TableCell>
                    <TableCell className="text-right">
                      <PlannedValue r={p.rolledUp} />
                    </TableCell>
                    <TableCell className="text-right">
                      <Variance minutes={p.rolledUp.partial || !s.complete ? null : diff} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

export function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}
