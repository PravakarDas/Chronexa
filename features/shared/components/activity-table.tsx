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

/** One audit entry as shown in a record's Activity tab (already masked by the server). */
export interface ActivityRow {
  id: string;
  occurredAt: Date | string;
  action: string;
  actorName: string | null;
  actorType: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

function fmt(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return formatUtc(v);
  return String(v);
}

function Changes({
  before,
  after,
  labels,
  hidden,
}: {
  before: ActivityRow["before"];
  after: ActivityRow["after"];
  labels: Record<string, string>;
  hidden: ReadonlySet<string>;
}) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter(
    (k) => !hidden.has(k),
  );
  if (keys.length === 0) return <span className="text-muted-foreground">—</span>;
  return (
    <ul className="space-y-0.5">
      {keys.map((k) => (
        <li key={k}>
          <span className="text-muted-foreground">{labels[k] ?? k}:</span>{" "}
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

/**
 * Paginated audit history of one record. Values come from the server already
 * masked with the viewer's field permissions; hidden keys are only noise
 * (identifiers) and are not a security boundary.
 */
export function ActivityTable({
  rows,
  page,
  total,
  pageSize,
  basePath,
  description,
  fieldLabels,
  hiddenKeys,
  tab = "activity",
  pageKey = "page",
}: {
  rows: ActivityRow[];
  page: number;
  total: number;
  pageSize: number;
  basePath: string;
  /** The tab and page query keys of the pager links (defaults: activity, page). */
  tab?: string;
  pageKey?: string;
  description: string;
  fieldLabels: Record<string, string>;
  hiddenKeys: ReadonlySet<string>;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{description}</p>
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
                  <Changes before={r.before} after={r.after} labels={fieldLabels} hidden={hiddenKeys} />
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
              <Link aria-disabled={page <= 1} href={`${basePath}?tab=${tab}&${pageKey}=${Math.max(1, page - 1)}`}>
                Previous
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline" disabled={page >= pages}>
              <Link aria-disabled={page >= pages} href={`${basePath}?tab=${tab}&${pageKey}=${Math.min(pages, page + 1)}`}>
                Next
              </Link>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
