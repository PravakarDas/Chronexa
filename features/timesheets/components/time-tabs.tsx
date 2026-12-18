// Time sections of the project and task pages (server-rendered). Every
// figure comes from the timesheet services for this viewer; actions appear
// only when the server allows them, and the services check again on save.
import type { ActivityRow } from "@/features/shared/components/activity-table";
import type { EntryList } from "@/server/modules/timesheets/entry-service";
import type { BillingDefaultView, PlannedHoursView } from "@/server/modules/timesheets/budget-service";
import type { ProjectTimeSummary, TaskTimeSummary } from "@/server/modules/timesheets/report-service";
import { toEntryRowData } from "../lib/rows";
import { EntriesTable } from "./entries-table";
import { LogTimeButton } from "./entry-actions";
import { BillingDefaultControl, PlannedHoursButton, type PlannedHoursData } from "./planned-hours";
import { ProjectSummaryView, TaskSummaryView } from "./report-views";
import { TimeActivity } from "./time-activity";

export interface ActivityPageData {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
}

function plannedData(v: PlannedHoursView): PlannedHoursData {
  const values: PlannedHoursData["values"] = {};
  if (v.proposedMinutes !== undefined) values.proposedMinutes = v.proposedMinutes;
  if (v.approvedMinutes !== undefined) values.approvedMinutes = v.approvedMinutes;
  if (v.estimatedMinutes !== undefined) values.estimatedMinutes = v.estimatedMinutes;
  return { projectId: v.projectId, taskId: v.taskId, version: v.version, values, editable: v.allowed.edit };
}

function EntriesSection({ entries, moreHref }: { entries: EntryList; moreHref: string }) {
  return (
    <section aria-labelledby="time-entries" className="space-y-2">
      <h3 id="time-entries" className="text-sm font-medium">
        Recent entries
      </h3>
      <EntriesTable
        rows={entries.rows.map(toEntryRowData)}
        total={entries.total}
        page={1}
        pageSize={entries.pageSize}
        sortable={false}
        billing={entries.totals.billableMinutes !== undefined}
        emptyText="No time recorded yet."
        moreHref={moreHref}
      />
    </section>
  );
}

export function ProjectTimeTab({
  project,
  summary,
  planned,
  billing,
  entries,
  canLog,
  readOnlyReason,
  plannedActivity,
  billingActivity,
}: {
  project: { id: string; label: string };
  summary: ProjectTimeSummary;
  planned: PlannedHoursView | null;
  billing: BillingDefaultView | null;
  entries: EntryList | null;
  canLog: boolean;
  readOnlyReason: string | null;
  plannedActivity: ActivityPageData | null;
  billingActivity: ActivityPageData | null;
}) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {billing?.billableByDefault !== undefined ? (
          <BillingDefaultControl
            projectId={project.id}
            version={billing.version}
            billableByDefault={billing.billableByDefault}
            canEdit={billing.allowed.edit}
          />
        ) : (
          <span />
        )}
        <div className="flex flex-wrap gap-2">
          {planned && <PlannedHoursButton data={plannedData(planned)} />}
          {canLog && <LogTimeButton defaults={{ project }} label="Log time" />}
        </div>
      </div>
      {readOnlyReason && (
        <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {readOnlyReason}
        </p>
      )}
      <ProjectSummaryView s={summary} />
      {entries && <EntriesSection entries={entries} moreHref={`/timesheets?view=all&project=${project.id}`} />}
      {plannedActivity && (
        <section aria-labelledby="planned-activity" className="space-y-2">
          <h3 id="planned-activity" className="text-sm font-medium">
            Planned hours history
          </h3>
          <TimeActivity
            {...plannedActivity}
            basePath={`/projects/${project.id}`}
            tab="time"
            pageKey="ppage"
            description="Changes to this project's planned hours. Times are UTC."
          />
        </section>
      )}
      {billingActivity && (
        <section aria-labelledby="billing-activity" className="space-y-2">
          <h3 id="billing-activity" className="text-sm font-medium">
            Billing default history
          </h3>
          <TimeActivity
            {...billingActivity}
            basePath={`/projects/${project.id}`}
            tab="time"
            pageKey="bpage"
            description="Changes to this project's billing default. Times are UTC."
          />
        </section>
      )}
    </div>
  );
}

export function TaskTimeTab({
  project,
  task,
  summary,
  planned,
  entries,
  canLog,
  plannedActivity,
}: {
  project: { id: string; label: string };
  task: { id: string; label: string };
  summary: TaskTimeSummary;
  planned: PlannedHoursView | null;
  entries: EntryList | null;
  canLog: boolean;
  plannedActivity: ActivityPageData | null;
}) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap justify-end gap-2">
        {planned && <PlannedHoursButton data={plannedData(planned)} />}
        {canLog && <LogTimeButton defaults={{ project, task }} label="Log time" />}
      </div>
      <TaskSummaryView s={summary} />
      {entries && (
        <EntriesSection
          entries={entries}
          moreHref={`/timesheets?view=all&project=${project.id}&task=${task.id}`}
        />
      )}
      {plannedActivity && (
        <section aria-labelledby="task-planned-activity" className="space-y-2">
          <h3 id="task-planned-activity" className="text-sm font-medium">
            Planned hours history
          </h3>
          <TimeActivity
            {...plannedActivity}
            basePath={`/tasks/${task.id}`}
            tab="time"
            pageKey="ppage"
            description="Changes to this task's planned hours. Times are UTC."
          />
        </section>
      )}
    </div>
  );
}
