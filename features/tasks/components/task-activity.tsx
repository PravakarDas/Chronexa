import { ActivityTable, type ActivityRow } from "@/features/shared/components/activity-table";

// Labels of the audit payload properties written by the Tasks module.
// Description, client note and comment text are never in the log (change markers only),
// and references the reader cannot see are removed by the server.
const FIELD_LABELS: Record<string, string> = {
  code: "Code",
  name: "Name",
  priority: "Priority",
  startDate: "Start date",
  dueDate: "Due date",
  visibility: "Visibility",
  statusLabel: "Status",
  statusCategory: "Status category",
  ownerName: "Owner",
  employeeName: "Employee",
  reason: "Reason",
  cause: "Cause",
  cancelledSubtasks: "Subtasks cancelled",
  descriptionChanged: "Description changed",
  hasClientNotes: "Has client notes",
  clientNotesChanged: "Client notes changed",
  bodyChanged: "Text changed",
  removed: "Removed",
  byAuthor: "Removed by the author",
  bulk: "Bulk change",
  addedToTeam: "Added to the project team",
  status: "Status",
  dueDateChanged: "Due date changed",
  order: "Order",
};

// Identifiers are noise for readers (and references to records the reader
// cannot see are already removed by the server).
const HIDDEN = new Set([
  "projectId",
  "clientId",
  "taskId",
  "parentTaskId",
  "milestoneId",
  "statusId",
  "fromStatusId",
  "ownerUserId",
  "userId",
  "assignmentId",
  "dependencyId",
  "predecessorTaskId",
  "successorTaskId",
  "commentId",
  "orderedIds",
]);

export function TaskActivity({
  rows,
  page,
  total,
  pageSize,
  basePath,
  kind = "task",
}: {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
  basePath: string;
  kind?: "task" | "milestone";
}) {
  return (
    <ActivityTable
      rows={rows}
      page={page}
      total={total}
      pageSize={pageSize}
      basePath={basePath}
      description={
        kind === "task"
          ? "Changes to this task: details, status, owner, assignees, dependencies and comments (without their text). Times are UTC."
          : "Changes to this milestone. Times are UTC."
      }
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
