import { ActivityTable, type ActivityRow } from "@/features/shared/components/activity-table";

const FIELD_LABELS: Record<string, string> = {
  code: "Code",
  name: "Name",
  priority: "Priority",
  plannedStartDate: "Planned start",
  deadline: "Deadline",
  statusLabel: "Status",
  fromStatusLabel: "Previous status",
  statusCategory: "Status category",
  actualCompletionDate: "Completion date",
  archived: "Archived",
  employeeName: "Employee",
  ownerName: "Owner",
  // Link titles and addresses are never in the activity (removed by the
  // server, also from older entries); only change markers.
  titleChanged: "Title changed",
  urlChanged: "Address changed",
  visibility: "Visibility",
  pricingModel: "Pricing model",
  currencyCode: "Currency",
  agreedAmount: "Agreed amount",
  hourlyRate: "Hourly rate",
  throughFinance: "Changed in Finance",
  contractRateCleared: "Contract USD rate cleared",
  copied: "Copied",
  linkCount: "Links copied",
  descriptionChanged: "Description changed",
  clientNotesChanged: "Client-visible notes changed",
  internalNotesChanged: "Internal notes changed",
  cancellationReasonChanged: "Cancellation reason changed",
};
// Identifiers are noise for readers. Note and description text is never in
// the log; pricing values are removed by the server for non-readers.
const HIDDEN = new Set([
  "projectId",
  "clientId",
  "ownerUserId",
  "statusId",
  "fromStatusId",
  "marketplaceId",
  "zohoApplicationIds",
  "assignmentId",
  "userId",
  "linkId",
  "newProjectId",
  "assignedUserIds",
  "sourceProjectId",
]);

export function ProjectActivity({
  rows,
  page,
  total,
  pageSize,
  basePath,
}: {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
  basePath: string;
}) {
  return (
    <ActivityTable
      rows={rows}
      page={page}
      total={total}
      pageSize={pageSize}
      basePath={basePath}
      description="Changes to this project, its team, links and pricing. Times are UTC. Values you are not allowed to see are not shown."
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
