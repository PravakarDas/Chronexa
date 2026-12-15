import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { auditActionLabel, formatUtc } from "@/features/access/lib/labels";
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

function fmt(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return formatUtc(v);
  return String(v);
}

function Changes({ before, after }: { before: ActivityEntry["before"]; after: ActivityEntry["after"] }) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter(
    (k) => !HIDDEN.has(k),
  );
  if (keys.length === 0) return <span className="text-muted-foreground">—</span>;
  return (
    <ul className="space-y-0.5">
      {keys.map((k) => (
        <li key={k}>
          <span className="text-muted-foreground">{FIELD_LABELS[k] ?? k}:</span>{" "}
          {before && k in before ? (
            <>
              <span className="line-through decoration-muted-foreground/60">{fmt(before[k])}</span> →{" "}
            </>
          ) : null}
          {fmt(after?.[k])}
        </li>
      ))}
    </ul>
  );
}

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
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">Changes made to this employee record. Times are UTC.</p>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-48">When</TableHead>
              <TableHead>Change</TableHead>
              <TableHead>By</TableHead>
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                  No activity recorded.
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="whitespace-nowrap text-sm">{formatUtc(r.occurredAt)}</TableCell>
                <TableCell className="text-sm font-medium">{auditActionLabel(r.action)}</TableCell>
                <TableCell className="text-sm">{r.actorName ?? (r.actorType === "system" ? "System" : "—")}</TableCell>
                <TableCell className="text-sm">
                  <Changes before={r.before} after={r.after} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {pages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Page {page} of {pages}
          </span>
          <div className="flex gap-2">
            <Button asChild size="sm" variant="outline" disabled={page <= 1}>
              <Link aria-disabled={page <= 1} href={`${basePath}?tab=activity&page=${Math.max(1, page - 1)}`}>
                Previous
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline" disabled={page >= pages}>
              <Link aria-disabled={page >= pages} href={`${basePath}?tab=activity&page=${Math.min(pages, page + 1)}`}>
                Next
              </Link>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
