import { ActivityTable } from "@/features/shared/components/activity-table";
import { TAG_STATUS_LABELS } from "@/server/modules/tags/constants";
import type { listTagActivity } from "@/server/modules/tags/activity-service";

const FIELD_LABELS: Record<string, string> = {
  customerEmail: "Customer",
  requestedOn: "Requested",
  status: "Status",
  statusDate: "Status date",
  application: "Application",
  developers: "Developers",
  commissionAmount: "Commission (USD)",
  entryDate: "Commission date",
  notesGiven: "Notes recorded",
  notesChanged: "Notes changed",
  reasonGiven: "Reason recorded",
};

// Identifiers are noise for readers.
const HIDDEN = new Set([
  "projectId",
  "clientId",
  "taskId",
  "zohoApplicationId",
  "developerUserIds",
  "commissionRuleId",
]);

type Payload = Record<string, unknown> | null;

/** Adds readable values for the ids and codes the viewer may read. */
function readable(
  payload: Payload,
  applications: ReadonlyMap<string, string>,
): Payload {
  if (!payload) return null;
  const { status, zohoApplicationId, developerUserIds } = payload;
  return {
    ...payload,
    ...(typeof status === "string" && Object.hasOwn(TAG_STATUS_LABELS, status)
      ? { status: TAG_STATUS_LABELS[status as keyof typeof TAG_STATUS_LABELS] }
      : {}),
    ...(typeof zohoApplicationId === "string"
      ? { application: applications.get(zohoApplicationId) ?? "Archived" }
      : {}),
    ...(Array.isArray(developerUserIds)
      ? { developers: `${developerUserIds.length} selected` }
      : {}),
  };
}

export function TagActivity({
  activity,
  applications,
  basePath,
}: {
  activity: Awaited<ReturnType<typeof listTagActivity>>;
  applications: ReadonlyMap<string, string>;
  basePath: string;
}) {
  return (
    <ActivityTable
      {...activity}
      rows={activity.rows.map((r) => ({
        ...r,
        before: readable(r.before as Payload, applications),
        after: readable(r.after as Payload, applications),
      }))}
      basePath={basePath}
      description="Who changed what. Times are UTC. Reasons and notes are never in the log."
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
