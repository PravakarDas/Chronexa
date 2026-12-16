import { ActivityTable } from "@/features/shared/components/activity-table";
import type { ActivityEntry } from "@/server/modules/employees/activity-service";

const FIELD_LABELS: Record<string, string> = {
  name: "Name",
  email: "Email",
  jobTitle: "Job title",
  department: "Department",
  phone: "Phone",
  employeeCode: "Employee code",
  startDate: "Start date",
  roleName: "Role",
  status: "Status",
  sessionsRevoked: "Sessions revoked",
  expiresAt: "Expires",
  invitationExpiresAt: "Invitation expires",
  reason: "Reason",
};
// Identifiers are noise for readers; the role name is shown instead.
const HIDDEN = new Set(["roleId", "invitationId", "invitationRevoked"]);

export function EmployeeActivity({
  rows,
  page,
  total,
  pageSize,
  basePath,
}: {
  rows: ActivityEntry[];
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
      description="Changes made to this employee record. Times are UTC."
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
