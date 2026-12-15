import { Badge } from "@/components/ui/badge";
import type { EmployeeListStatus } from "@/server/modules/employees/validation";

const LABELS: Record<EmployeeListStatus, string> = {
  active: "Active",
  inactive: "Inactive",
  invited: "Invitation pending",
  expired: "Invitation expired",
};

export const STATUS_FILTERS: { value: EmployeeListStatus; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "invited", label: "Invitation pending" },
  { value: "expired", label: "Invitation expired" },
  { value: "inactive", label: "Inactive" },
];

/** Black-and-white status badge; meaning is in the text, not the colour. */
export function EmployeeStatusBadge({
  status,
  sendFailed = false,
}: {
  status: EmployeeListStatus;
  sendFailed?: boolean;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge
        variant={status === "active" ? "secondary" : "outline"}
        className={status === "inactive" || status === "expired" ? "text-muted-foreground" : undefined}
      >
        {LABELS[status]}
      </Badge>
      {sendFailed && status === "invited" && (
        <Badge variant="outline" className="border-dashed">
          Email not sent
        </Badge>
      )}
    </span>
  );
}
