"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/features/projects/lib/format";
import { useUrlParams } from "@/features/projects/lib/use-url-params";
import { RESTRICTED_PROJECT, RESTRICTED_TASK } from "../lib/labels";
import type { EntryRowData } from "../lib/rows";
import { hours } from "../lib/time";

/**
 * Time entries with server-side sort and pagination (URL query). Rows open
 * the entry's page. Billing columns appear only when the server sent them.
 */
export function EntriesTable({
  rows,
  total,
  page,
  pageSize,
  showEmployee = true,
  sortable = true,
  billing,
  emptyText = "No time entries match.",
  moreHref,
}: {
  rows: EntryRowData[];
  total: number;
  page: number;
  pageSize: number;
  showEmployee?: boolean;
  sortable?: boolean;
  billing: boolean;
  emptyText?: string;
  /** Embedded (first page only): link to the full list instead of a pager. */
  moreHref?: string;
}) {
  const { params, go } = useUrlParams();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const sort = params.get("sort") ?? "workDate";
  const dir = params.get("dir") === "asc" ? "asc" : "desc";

  const head = (key: string, label: string, className?: string) => {
    if (!sortable) return <TableHead className={className}>{label}</TableHead>;
    const active = sort === key;
    return (
      <TableHead className={className} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}>
        <button
          type="button"
          onClick={() => go({ sort: key, dir: active && dir === "desc" ? "asc" : "desc" })}
          className="inline-flex items-center gap-1 font-medium hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          aria-label={`Sort by ${label}${active ? (dir === "asc" ? ", currently ascending" : ", currently descending") : ""}`}
        >
          {label}
          {active &&
            (dir === "asc" ? <IconArrowUp className="size-3" aria-hidden /> : <IconArrowDown className="size-3" aria-hidden />)}
        </button>
      </TableHead>
    );
  };

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {head("workDate", "Date")}
              {showEmployee && head("employee", "Employee")}
              <TableHead>Project and task</TableHead>
              <TableHead>Mode</TableHead>
              {head("duration", "Duration", "text-right")}
              {billing && <TableHead className="text-right">Billable</TableHead>}
              {billing && <TableHead className="text-right">Non-billable</TableHead>}
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  {emptyText}
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.id} className={r.voided ? "text-muted-foreground" : undefined}>
                <TableCell className="whitespace-nowrap">
                  <Link href={`/timesheets/entries/${r.id}`} className="font-medium hover:underline">
                    {formatDate(r.workDate)}
                  </Link>
                </TableCell>
                {showEmployee && (
                  <TableCell>
                    {r.employeeName}
                    {!r.employeeActive && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}
                  </TableCell>
                )}
                <TableCell>
                  <div className={r.projectLabel ? undefined : "italic text-muted-foreground"}>
                    {r.projectLabel ?? RESTRICTED_PROJECT}
                  </div>
                  {(r.taskLabel || r.taskRestricted) && (
                    <div className={`text-xs ${r.taskLabel ? "text-muted-foreground" : "italic text-muted-foreground"}`}>
                      {r.taskLabel ?? RESTRICTED_TASK}
                    </div>
                  )}
                </TableCell>
                <TableCell className="text-sm">
                  {r.mode === "sessions" ? "Sessions" : "Duration"}
                  {r.overridden && <span className="ml-1 text-xs text-muted-foreground">(override)</span>}
                </TableCell>
                <TableCell className="text-right tabular-nums">{hours(r.durationMinutes)}</TableCell>
                {billing && (
                  <TableCell className="text-right tabular-nums">
                    {r.billableMinutes !== undefined ? hours(r.billableMinutes) : "—"}
                  </TableCell>
                )}
                {billing && (
                  <TableCell className="text-right tabular-nums">
                    {r.billableMinutes !== undefined ? hours(r.durationMinutes - r.billableMinutes) : "—"}
                  </TableCell>
                )}
                <TableCell>{r.voided ? <Badge variant="outline">Voided</Badge> : <Badge variant="secondary">Active</Badge>}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          {total} {total === 1 ? "entry" : "entries"}
          {!moreHref && pages > 1 ? ` · page ${page} of ${pages}` : ""}
        </span>
        {moreHref && total > rows.length && (
          <Link href={moreHref} className="underline">
            Open all entries
          </Link>
        )}
        {!moreHref && pages > 1 && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go({ page: page - 1 })}>
              Previous
            </Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => go({ page: page + 1 })}>
              Next
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
