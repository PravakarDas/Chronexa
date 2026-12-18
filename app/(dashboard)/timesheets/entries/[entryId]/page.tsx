import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/features/access/components/page-header";
import { formatUtc } from "@/features/access/lib/labels";
import { formatDate } from "@/features/projects/lib/format";
import { EntryActions } from "@/features/timesheets/components/entry-actions";
import { TimeActivity } from "@/features/timesheets/components/time-activity";
import {
  RESTRICTED_PROJECT,
  RESTRICTED_TASK,
  RESTRICTED_TASK_ID,
  refLabel,
} from "@/features/timesheets/lib/labels";
import { hours } from "@/features/timesheets/lib/time";
import { instantToCompanyLocal } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { isAppError } from "@/server/core/authz/errors";
import { listEntryActivity } from "@/server/modules/timesheets/activity-service";
import { type TimeEntrySessionView, getEntry } from "@/server/modules/timesheets/entry-service";

export const metadata: Metadata = { title: "Time entry" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

function SessionsTable({ rows, caption }: { rows: TimeEntrySessionView[]; caption: string }) {
  const local = (d: Date) => instantToCompanyLocal(d);
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <caption className="sr-only">{caption}</caption>
        <TableHeader>
          <TableRow>
            <TableHead>Start</TableHead>
            <TableHead>End</TableHead>
            <TableHead className="text-right">Duration</TableHead>
            {rows.some((s) => s.supersededAt) && <TableHead>Replaced</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((s) => (
            <TableRow key={s.id}>
              <TableCell>{local(s.startedAt).time}</TableCell>
              <TableCell>
                {local(s.endedAt).time}
                {s.endsNextDay && <span className="ml-1 text-xs text-muted-foreground">(next day)</span>}
              </TableCell>
              <TableCell className="text-right tabular-nums">{hours(s.minutes)}</TableCell>
              {s.supersededAt && <TableCell className="text-sm">{formatUtc(s.supersededAt)}</TableCell>}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default async function TimeEntryPage({
  params,
  searchParams,
}: {
  params: Promise<{ entryId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { entryId } = await params;
  const sp = await searchParams;
  const { actor } = await requirePagePermission("timesheets.view");
  if (!UUID.test(entryId)) notFound();

  // Missing and out-of-scope entries are the same NOT_FOUND.
  const e = await getEntry(actor, entryId).catch((err) => {
    if (isAppError(err) && (err.code === "NOT_FOUND" || err.code === "VALIDATION")) notFound();
    throw err;
  });
  const activityPage = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const activity = e.allowed.viewActivity
    ? await listEntryActivity(actor, { entryId: e.id, page: activityPage }).catch((err) => {
        if (isAppError(err) && err.code === "NOT_FOUND") return null;
        throw err;
      })
    : null;

  const projectLabel = e.project ? refLabel(e.project) : RESTRICTED_PROJECT;
  const taskLabel = e.task ? refLabel(e.task) : e.taskRestricted ? RESTRICTED_TASK : "Project-level time (no task)";
  const summary = `${e.employee.name}, ${formatDate(e.workDate)}, ${hours(e.durationMinutes)}`;
  // The edit form needs the project (writes need it visible anyway).
  const formEntry = e.project
    ? {
        id: e.id,
        version: e.version,
        projectId: e.project.id,
        projectLabel,
        // A hidden task's id is never sent: a placeholder keeps "unchanged"
        // distinguishable from "no task"; only a new choice is submitted.
        taskId: e.task?.id ?? (e.taskRestricted ? RESTRICTED_TASK_ID : null),
        taskLabel: e.task ? refLabel(e.task) : null,
        employeeName: e.employee.name,
        workDate: e.workDate,
        mode: e.mode,
        durationMinutes: e.durationMinutes,
        enteredMinutes: e.enteredMinutes,
        sessions: e.sessions.map((s) => {
          const start = instantToCompanyLocal(s.startedAt).time;
          return { start, end: s.minutes === 1440 ? start : instantToCompanyLocal(s.endedAt).time, fullDay: s.minutes === 1440 };
        }),
        overrideMinutes: e.overrideMinutes,
        overrideReason: e.overrideReason,
        description: e.description,
        ...(e.billableMinutes !== undefined ? { billableMinutes: e.billableMinutes } : {}),
        canEditBilling: e.allowed.editBilling,
      }
    : null;

  const facts: [string, React.ReactNode][] = [
    ["Employee", `${e.employee.name}${e.employee.active ? "" : " (inactive)"}`],
    [
      "Project",
      e.project && can(actor, "projects.view") ? (
        <Link href={`/projects/${e.project.id}`} className="hover:underline">
          {projectLabel}
        </Link>
      ) : (
        <span className={e.project ? undefined : "italic text-muted-foreground"}>{projectLabel}</span>
      ),
    ],
  ];
  if (e.client) facts.push(["Client", refLabel(e.client)]);
  facts.push(
    [
      "Task",
      e.task ? (
        <Link href={`/tasks/${e.task.id}`} className="hover:underline">
          {taskLabel}
        </Link>
      ) : (
        <span className="text-muted-foreground">{taskLabel}</span>
      ),
    ],
    ["Work date", formatDate(e.workDate)],
    ["Entered as", e.mode === "sessions" ? "Work sessions" : "Duration"],
    ["Duration", hours(e.durationMinutes)],
  );
  if (e.mode === "sessions" && e.sessionsMinutes !== null) {
    facts.push(["Calculated from sessions", hours(e.sessionsMinutes)]);
  }
  if (e.overrideMinutes !== null) {
    facts.push(["Override", hours(e.overrideMinutes)], ["Override reason", e.overrideReason ?? "—"]);
  }
  if (e.billableMinutes !== undefined) {
    facts.push(["Billable", hours(e.billableMinutes)], ["Non-billable", hours(e.nonBillableMinutes ?? 0)]);
  }
  facts.push(
    ["Note", e.description ? <span className="whitespace-pre-wrap">{e.description}</span> : "—"],
    ["Recorded by", e.createdByName ?? "—"],
    ["Recorded", formatUtc(e.createdAt)],
  );

  return (
    <div className="space-y-4">
      <Link href="/timesheets" className="text-sm text-muted-foreground hover:underline">
        ← Timesheets
      </Link>
      <PageHeader
        title="Time entry"
        description={
          <span className="flex flex-wrap items-center gap-2">
            {summary}
            {e.voided ? <Badge variant="outline">Voided</Badge> : <Badge variant="secondary">Active</Badge>}
          </span>
        }
      >
        {!e.voided && (
          <EntryActions
            entry={formEntry}
            allowed={e.allowed}
            dialogRef={{
              id: e.id,
              version: e.version,
              projectId: e.project?.id ?? "",
              summary,
              tasksAvailable: can(actor, "tasks.view"),
            }}
          />
        )}
      </PageHeader>

      {e.voided && (
        <div role="status" className="space-y-1 rounded-md border border-dashed p-3 text-sm">
          <p>
            Voided{e.voidedAt ? ` on ${formatUtc(e.voidedAt)}` : ""}
            {e.voidedByName ? ` by ${e.voidedByName}` : ""}. It is no longer counted.
          </p>
          {e.voidReason && <p className="text-muted-foreground">Reason: {e.voidReason}</p>}
          {e.replacedByEntryId && (
            <p>
              Moved:{" "}
              <Link href={`/timesheets/entries/${e.replacedByEntryId}`} className="underline">
                open the replacement entry
              </Link>
            </p>
          )}
        </div>
      )}
      {e.replacesEntryId && (
        <p className="text-sm text-muted-foreground">
          This entry replaces a moved entry:{" "}
          <Link href={`/timesheets/entries/${e.replacesEntryId}`} className="underline">
            open the original
          </Link>
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
            {facts.map(([k, v]) => (
              <div key={k}>
                <dt className="text-xs text-muted-foreground">{k}</dt>
                <dd className="text-sm">{v}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>

      {e.sessions.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Work sessions</CardTitle>
          </CardHeader>
          <CardContent>
            <SessionsTable rows={e.sessions} caption="Current work sessions (company time zone)" />
          </CardContent>
        </Card>
      )}
      {e.supersededSessions.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Earlier sessions</CardTitle>
          </CardHeader>
          <CardContent>
            <SessionsTable rows={e.supersededSessions} caption="Replaced work sessions, newest first" />
          </CardContent>
        </Card>
      )}

      {activity && (
        <section aria-labelledby="entry-activity" className="space-y-2">
          <h2 id="entry-activity" className="text-lg font-semibold">
            Activity
          </h2>
          <TimeActivity
            rows={activity.rows}
            page={activity.page}
            total={activity.total}
            pageSize={activity.pageSize}
            basePath={`/timesheets/entries/${e.id}`}
            description="Changes to this time entry. Note and reason text is never logged. Times are UTC."
          />
        </section>
      )}
    </div>
  );
}
