import { ActivityTable, type ActivityRow } from "@/features/shared/components/activity-table";

const FIELD_LABELS: Record<string, string> = {
  code: "Code",
  type: "Type",
  name: "Name",
  countryCode: "Country",
  website: "Website",
  industry: "Industry",
  address: "Address",
  phone: "Phone",
  email: "Email",
  jobTitle: "Job title",
  clientSince: "Client since",
  status: "Status",
  archived: "Archived",
  isPrimary: "Primary",
  primaryContactName: "Primary contact",
  internalNotesChanged: "Internal notes changed",
  ownerName: "Owner",
  portalEnabled: "Client portal enabled",
  accessStatus: "Portal access",
  emailStatus: "Activation email",
  reason: "Reason",
  sessionsRevoked: "Sessions ended",
  linksRevoked: "Login links cancelled",
};
// Identifiers are noise for readers. Internal-note text is never in the log.
const HIDDEN = new Set([
  "contactId",
  "accessId",
  "primaryContactId",
  "ownerUserId",
  "marketplaceId",
  "preferredChannelId",
]);

export function ClientActivity({
  rows,
  page,
  total,
  pageSize,
  basePath,
  tab,
  pageKey,
}: {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
  basePath: string;
  /** Where the pager links lead (defaults: the Activity tab). */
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
      tab={tab}
      pageKey={pageKey}
      description="Changes to this client and its contacts. Times are UTC. Values you are not allowed to see are not shown."
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
