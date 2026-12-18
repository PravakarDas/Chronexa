import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/features/access/components/page-header";
import { formatDate } from "@/features/projects/lib/format";
import { EntriesTable } from "@/features/timesheets/components/entries-table";
import { LogTimeButton } from "@/features/timesheets/components/entry-actions";
import { EntryFilters } from "@/features/timesheets/components/entry-filters";
import { TimesheetsNav } from "@/features/timesheets/components/timesheets-nav";
import { RESTRICTED_PROJECT, refLabel } from "@/features/timesheets/lib/labels";
import { toEntryRowData } from "@/features/timesheets/lib/rows";
import { dayLabel, hours } from "@/features/timesheets/lib/time";
import { addDays, companyToday, isIsoDate, weekStartOf } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { isAppError } from "@/server/core/authz/errors";
import { canField } from "@/server/core/authz/fields";
import { type EntryList, listEntries } from "@/server/modules/timesheets/entry-service";
import { timeFilterLabels } from "@/server/modules/timesheets/options-service";
import { myWeeklyTime } from "@/server/modules/timesheets/report-service";
import { ENTRY_SORTS } from "@/server/modules/timesheets/validation";

export const metadata: Metadata = { title: "Timesheets" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
function oneOf<T extends string>(list: readonly T[], v: string | undefined): T | undefined {
  return list.find((x) => x === v);
}
const id = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);
const date = (v: string | undefined) => (v && isIsoDate(v) ? v : undefined);
const pageOf = (v: string | undefined) => Math.min(100_000, Math.max(1, Number.parseInt(v ?? "1", 10) || 1));

/** A list, or the validation message of the filters (no other error is caught). */
async function safeList(run: () => Promise<EntryList>): Promise<EntryList | string> {
  try {
    return await run();
  } catch (err) {
    if (isAppError(err) && (err.code === "VALIDATION" || err.code === "NOT_FOUND")) return err.message;
    throw err;
  }
}

export default async function TimesheetsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("timesheets.view");
  const view = first(sp.view) === "all" ? "all" : "week";
  const canCreate = can(actor, "timesheets.create");
  const today = companyToday();
  const sort = oneOf(ENTRY_SORTS, first(sp.sort));
  const dir = oneOf(["asc", "desc"] as const, first(sp.dir));
  const page = pageOf(first(sp.page));

  const header = (
    <PageHeader
      title="Timesheets"
      description={
        grant.scope === "all"
          ? "Your time, and the time entries of the projects you can see."
          : grant.scope === "assigned"
            ? "Your time, and the time entries of the projects you own or are on the team of."
            : "Your own time entries."
      }
    >
      {canCreate && <LogTimeButton defaults={{ workDate: today }} />}
    </PageHeader>
  );

  if (view === "week") {
    const weekStart = weekStartOf(date(first(sp.week)) ?? today);
    const weekEnd = addDays(weekStart, 6);
    const [week, list] = await Promise.all([
      myWeeklyTime(actor, { weekOf: weekStart }),
      safeList(() =>
        listEntries(actor, { mine: true, from: weekStart, to: weekEnd, sort, dir, page }),
      ),
    ]);
    const billing = week.total.billableMinutes !== undefined;
    const weekHref = (d: string) => `/timesheets?week=${d}`;
    return (
      <div className="space-y-4">
        {header}
        <TimesheetsNav current="week" />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold">
            Week of {formatDate(weekStart)} – {formatDate(weekEnd)}
          </h2>
          <nav aria-label="Week" className="flex gap-2">
            <Button asChild size="sm" variant="outline">
              <Link href={weekHref(addDays(weekStart, -7))}>Previous week</Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href="/timesheets" aria-current={weekStart === weekStartOf(today) ? "page" : undefined}>
                This week
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href={weekHref(addDays(weekStart, 7))}>Next week</Link>
            </Button>
          </nav>
        </div>
        <ul className="grid gap-2 sm:grid-cols-4 lg:grid-cols-8" aria-label="Daily totals">
          {week.days.map((d) => (
            <li key={d.date} className={`rounded-md border p-3 ${d.date === today ? "border-foreground" : ""}`}>
              <p className="text-xs text-muted-foreground">
                {dayLabel(d.date)}
                {d.date === today && <span className="sr-only"> (today)</span>}
              </p>
              <p className="text-lg font-semibold tabular-nums">{hours(d.durationMinutes)}</p>
              {d.billableMinutes !== undefined && (
                <p className="text-xs text-muted-foreground tabular-nums">Billable {hours(d.billableMinutes)}</p>
              )}
            </li>
          ))}
          <li className="rounded-md border bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Week total</p>
            <p className="text-lg font-semibold tabular-nums">{hours(week.total.durationMinutes)}</p>
            {week.total.billableMinutes !== undefined && (
              <p className="text-xs text-muted-foreground tabular-nums">
                Billable {hours(week.total.billableMinutes)} · Non-billable {hours(week.total.nonBillableMinutes ?? 0)}
              </p>
            )}
          </li>
        </ul>
        {week.projects.length > 0 && (
          <section aria-labelledby="week-projects" className="space-y-2">
            <h3 id="week-projects" className="text-sm font-medium">
              By project
            </h3>
            <ul className="flex flex-wrap gap-2">
              {week.projects.map((p) => (
                <li key={p.project?.id ?? "restricted"}>
                  <Badge variant="outline" className="font-normal">
                    {p.project ? refLabel(p.project) : RESTRICTED_PROJECT}: {hours(p.durationMinutes)}
                  </Badge>
                </li>
              ))}
            </ul>
          </section>
        )}
        {typeof list === "string" ? (
          <p role="alert" className="text-sm text-destructive">
            {list}
          </p>
        ) : (
          <EntriesTable
            rows={list.rows.map(toEntryRowData)}
            total={list.total}
            page={list.page}
            pageSize={list.pageSize}
            showEmployee={false}
            billing={billing}
            emptyText={canCreate ? "No time recorded this week. Use “Record time” to add an entry." : "No time recorded this week."}
          />
        )}
      </div>
    );
  }

  // ---------------------------------------------------------------- all visible entries
  const billingRead = canField(actor, "timesheets", "billing", "read");
  const tasksOn = can(actor, "tasks.view");
  const requested = {
    employeeUserId: id(first(sp.employee)),
    clientId: id(first(sp.client)),
    projectId: id(first(sp.project)),
    taskId: id(first(sp.task)),
  };
  // Only ids the viewer could have chosen in a picker are applied; others
  // are dropped without saying why (no probing of hidden records).
  const labels = await timeFilterLabels(actor, requested);
  const projectId = labels.project ? requested.projectId : undefined;
  const taskId =
    labels.task && projectId && labels.taskProjectId === projectId ? requested.taskId : undefined;
  const filters = {
    from: date(first(sp.from)),
    to: date(first(sp.to)),
    employeeUserId: labels.employee ? requested.employeeUserId : undefined,
    clientId: labels.client ? requested.clientId : undefined,
    projectId,
    taskId,
    mode: oneOf(["duration", "sessions"] as const, first(sp.mode)),
    billing: billingRead ? oneOf(["billable", "non_billable", "partial"] as const, first(sp.billing)) : undefined,
    voided: oneOf(["exclude", "include", "only"] as const, first(sp.voided)),
  };
  const list = await safeList(() => listEntries(actor, { ...filters, sort, dir, page }));
  const pick = (v: string | undefined, label: string | null) => (v && label ? { id: v, label } : null);

  return (
    <div className="space-y-4">
      {header}
      <TimesheetsNav current="all" />
      <EntryFilters
        state={{
          from: filters.from ?? "",
          to: filters.to ?? "",
          employee: pick(filters.employeeUserId, labels.employee),
          client: pick(filters.clientId, labels.client),
          project: pick(filters.projectId, labels.project),
          task: pick(filters.taskId, labels.task),
          mode: filters.mode ?? "__all",
          billing: filters.billing ?? "__all",
          voided: filters.voided ?? "exclude",
        }}
        showClient={can(actor, "clients.view")}
        showTasks={tasksOn}
        showBilling={billingRead}
      />
      {typeof list === "string" ? (
        <p role="alert" className="text-sm text-destructive">
          {list}
        </p>
      ) : (
        <>
          <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm" aria-label="Totals of the filtered active entries">
            <div>
              <dt className="inline text-muted-foreground">Total: </dt>
              <dd className="inline font-medium tabular-nums">{hours(list.totals.durationMinutes)}</dd>
            </div>
            {list.totals.billableMinutes !== undefined && (
              <>
                <div>
                  <dt className="inline text-muted-foreground">Billable: </dt>
                  <dd className="inline font-medium tabular-nums">{hours(list.totals.billableMinutes)}</dd>
                </div>
                <div>
                  <dt className="inline text-muted-foreground">Non-billable: </dt>
                  <dd className="inline font-medium tabular-nums">{hours(list.totals.nonBillableMinutes ?? 0)}</dd>
                </div>
              </>
            )}
            <div className="text-muted-foreground">Voided entries are never counted.</div>
          </dl>
          <EntriesTable
            rows={list.rows.map(toEntryRowData)}
            total={list.total}
            page={list.page}
            pageSize={list.pageSize}
            billing={list.totals.billableMinutes !== undefined}
          />
        </>
      )}
    </div>
  );
}
