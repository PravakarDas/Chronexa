import { ActivityTable, type ActivityRow } from "@/features/shared/components/activity-table";

// Labels of the audit payload properties written by the Timesheets module.
// Note, override and void reason text are never in the log (change markers
// only); values and references the reader may not see are removed by the
// server before they get here.
const FIELD_LABELS: Record<string, string> = {
  workDate: "Work date",
  mode: "Mode",
  durationMinutes: "Duration (minutes)",
  enteredMinutes: "Entered duration (minutes)",
  sessionsMinutes: "Sessions (minutes)",
  overrideMinutes: "Override (minutes)",
  billableMinutes: "Billable (minutes)",
  nonBillableMinutes: "Non-billable (minutes)",
  sessionCount: "Sessions",
  sessionsChanged: "Sessions changed",
  descriptionChanged: "Note changed",
  overrideReasonChanged: "Override reason changed",
  voided: "Voided",
  voidReasonRecorded: "Reason recorded",
  proposedMinutes: "Proposed (minutes)",
  approvedMinutes: "Approved (minutes)",
  estimatedMinutes: "Estimated (minutes)",
  billableByDefault: "Billable by default",
  employeeName: "Employee",
};

// Identifiers are noise for readers.
const HIDDEN = new Set([
  "projectId",
  "clientId",
  "taskId",
  "fromTaskId",
  "userId",
  "replacedByEntryId",
  "replacesEntryId",
  "requestId",
]);

export function TimeActivity({
  rows,
  page,
  total,
  pageSize,
  basePath,
  description,
  tab,
  pageKey,
}: {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
  basePath: string;
  description: string;
  tab?: string;
  pageKey?: string;
}) {
  return (
    <ActivityTable
      rows={rows}
      page={page}
      total={total}
      pageSize={pageSize}
      basePath={basePath}
      description={description}
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
      tab={tab}
      pageKey={pageKey}
    />
  );
}
