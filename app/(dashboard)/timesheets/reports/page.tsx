import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { formatDate } from "@/features/projects/lib/format";
import { type ReportChoice, ReportFilters } from "@/features/timesheets/components/report-filters";
import {
  CompletenessNotice,
  DaysTable,
  EmployeesTable,
  ProjectBucketsTable,
  ProjectSummaryView,
  TaskSummaryView,
  TeamTable,
} from "@/features/timesheets/components/report-views";
import { TimesheetsNav } from "@/features/timesheets/components/timesheets-nav";
import { addDays, companyToday, isIsoDate, weekStartOf } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { isAppError } from "@/server/core/authz/errors";
import { MAX_REPORT_RANGE_DAYS } from "@/server/modules/timesheets/constants";
import { timeFilterLabels } from "@/server/modules/timesheets/options-service";
import {
  employeeTimeSummary,
  myDailyTime,
  myWeeklyTime,
  projectTimeSummary,
  taskTimeSummary,
  teamTimeSummary,
} from "@/server/modules/timesheets/report-service";

export const metadata: Metadata = { title: "Time reports" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
const id = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);
const date = (v: string | undefined) => (v && isIsoDate(v) ? v : undefined);

/** The report, or the message of a refused parameter (range, hidden record). */
async function attempt<T>(run: () => Promise<T>): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    return { ok: true, data: await run() };
  } catch (err) {
    if (isAppError(err) && (err.code === "VALIDATION" || err.code === "NOT_FOUND")) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
}

export default async function TimeReportsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor } = await requirePagePermission("timesheets.view");
  const teamReports = can(actor, "timesheets.view_reports");
  const tasksOn = can(actor, "tasks.view");

  const reports: ReportChoice[] = [
    { key: "my-daily", label: "My time by day", uses: ["range"] },
    { key: "my-weekly", label: "My week by project", uses: ["week"] },
    ...(teamReports
      ? ([
          { key: "employees", label: "Employee summary", uses: ["range", "projectOptional"] },
          { key: "team", label: "Team week", uses: ["week"] },
        ] satisfies ReportChoice[])
      : []),
    { key: "project", label: "Project summary and planned vs actual", uses: ["range", "project"] },
    ...(tasksOn ? ([{ key: "task", label: "Task summary", uses: ["range", "task"] }] satisfies ReportChoice[]) : []),
  ];
  const report = reports.find((r) => r.key === first(sp.report)) ?? reports[0];

  const today = companyToday();
  const thisWeek = weekStartOf(today);
  const from = date(first(sp.from)) ?? thisWeek;
  const to = date(first(sp.to)) ?? today;
  const week = weekStartOf(date(first(sp.week)) ?? today);
  const requested = { projectId: id(first(sp.project)), taskId: id(first(sp.task)) };
  const labels = await timeFilterLabels(actor, requested);
  const project = labels.project && requested.projectId ? { id: requested.projectId, label: labels.project } : null;
  const task =
    labels.task && requested.taskId && project && labels.taskProjectId === project.id
      ? { id: requested.taskId, label: labels.task }
      : null;

  let body: React.ReactNode;
  switch (report.key) {
    case "my-daily": {
      const r = await attempt(() => myDailyTime(actor, { from, to }));
      body = r.ok ? <DaysTable days={r.data.days} total={r.data.total} /> : <Problem message={r.message} />;
      break;
    }
    case "my-weekly": {
      const r = await myWeeklyTime(actor, { weekOf: week });
      body = (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Week of {formatDate(r.weekStart)} – {formatDate(addDays(r.weekStart, 6))}
          </p>
          <DaysTable days={r.days} total={r.total} />
          <ProjectBucketsTable projects={r.projects} />
        </div>
      );
      break;
    }
    case "employees": {
      const r = await attempt(() => employeeTimeSummary(actor, { from, to, projectId: project?.id ?? null }));
      body = r.ok ? (
        <div className="space-y-4">
          <CompletenessNotice complete={r.data.complete} what="these totals" />
          <EmployeesTable employees={r.data.employees} total={r.data.total} />
        </div>
      ) : (
        <Problem message={r.message} />
      );
      break;
    }
    case "team": {
      const r = await teamTimeSummary(actor, { weekOf: week });
      body = (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Week of {formatDate(r.weekStart)} – {formatDate(addDays(r.weekStart, 6))}
          </p>
          <CompletenessNotice complete={r.complete} what="these totals" />
          <TeamTable dates={r.dates} employees={r.employees} />
        </div>
      );
      break;
    }
    case "project": {
      if (!project) {
        body = <p className="text-sm text-muted-foreground">Choose a project.</p>;
        break;
      }
      const r = await attempt(() => projectTimeSummary(actor, { projectId: project.id, from, to }));
      body = r.ok ? (
        <ProjectSummaryView s={r.data} entriesHref={`/timesheets?view=all&project=${project.id}&from=${from}&to=${to}`} />
      ) : (
        <Problem message={r.message} />
      );
      break;
    }
    default: {
      if (!task) {
        body = <p className="text-sm text-muted-foreground">Choose a project and a task.</p>;
        break;
      }
      const r = await attempt(() => taskTimeSummary(actor, { taskId: task.id, from, to }));
      body = r.ok ? <TaskSummaryView s={r.data} /> : <Problem message={r.message} />;
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Time reports"
        description={`Calculated from the active entries you can see; voided entries never count. Ranges of up to ${MAX_REPORT_RANGE_DAYS} days.`}
      />
      <TimesheetsNav current="reports" />
      <ReportFilters
        reports={reports}
        report={report.key}
        from={from}
        to={to}
        week={week}
        project={project}
        task={task}
        showTasks={tasksOn}
      />
      <section aria-label={report.label}>{body}</section>
    </div>
  );
}

function Problem({ message }: { message: string }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}
