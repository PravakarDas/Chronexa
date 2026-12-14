"use client";

import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AuditEntryView } from "@/server/modules/audit/service";
import { exportAuditCsvAction } from "@/server/modules/audit/actions";
import { AUDIT_ACTIONS, auditActionLabel, formatUtc } from "../lib/labels";
import { useServerAction } from "../lib/use-server-action";

const ANY = "any";

interface Props {
  rows: AuditEntryView[];
  total: number;
  page: number;
  pageSize: number;
  /** Filters as given to the server, echoed into the export. */
  filters: Record<string, string>;
  canExport: boolean;
  /** Show filters and pagination (false inside the role History tab). */
  navigable?: boolean;
}

export function AuditTable({ rows, total, page, pageSize, filters, canExport, navigable = true }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const { run, isPending } = useServerAction();
  const pages = Math.max(1, Math.ceil(total / pageSize));

  function go(next: Record<string, string | undefined>) {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(next)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    if (!("page" in next)) sp.delete("page");
    const qs = sp.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  async function exportCsv() {
    const res = await run(() => exportAuditCsvAction(filters), { refresh: false });
    if (!res.ok) return;
    const blob = new Blob([res.data.csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = res.data.filename;
    a.click();
    URL.revokeObjectURL(url);
    if (res.data.truncated) toast.warning(`Export limited to the newest ${res.data.rowCount} entries.`);
    else toast.success(`Exported ${res.data.rowCount} entries.`);
  }

  function toggle(id: string) {
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  return (
    <div className="space-y-4">
      {navigable && (
        <div className="flex flex-col gap-3 md:flex-row md:items-end">
          <div className="space-y-1">
            <Label htmlFor="audit-action">Action</Label>
            <Select value={params.get("action") ?? ANY} onValueChange={(v) => go({ action: v === ANY ? undefined : v })}>
              <SelectTrigger id="audit-action" className="w-full md:w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>All actions</SelectItem>
                {AUDIT_ACTIONS.map((a) => (
                  <SelectItem key={a} value={a}>
                    {auditActionLabel(a)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="audit-from">From (UTC)</Label>
            <Input
              id="audit-from"
              type="date"
              defaultValue={params.get("from") ?? ""}
              onChange={(e) => go({ from: e.target.value || undefined })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="audit-to">To (UTC)</Label>
            <Input
              id="audit-to"
              type="date"
              defaultValue={params.get("to") ?? ""}
              onChange={(e) => go({ to: e.target.value || undefined })}
            />
          </div>
          {params.toString() && (
            <Button variant="ghost" onClick={() => router.push(pathname)}>
              Clear filters
            </Button>
          )}
          {canExport && (
            <Button className="md:ml-auto" variant="outline" onClick={exportCsv} disabled={isPending}>
              {isPending ? "Exporting…" : "Export CSV"}
            </Button>
          )}
        </div>
      )}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8">
                <span className="sr-only">Details</span>
              </TableHead>
              <TableHead>When</TableHead>
              <TableHead>Who</TableHead>
              <TableHead>Action</TableHead>
              <TableHead>Entity</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No audit entries.
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => {
              const expanded = open.has(r.id);
              return (
                <Fragment key={r.id}>
                  <TableRow>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-7"
                        aria-expanded={expanded}
                        aria-label={expanded ? "Hide details" : "Show details"}
                        onClick={() => toggle(r.id)}
                      >
                        {expanded ? <IconChevronDown className="size-4" /> : <IconChevronRight className="size-4" />}
                      </Button>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-sm">{formatUtc(r.occurredAt)}</TableCell>
                    <TableCell>
                      {r.actorName ?? (r.actorType === "employee" ? "Unknown user" : r.actorType)}
                      {r.actorType !== "employee" && (
                        <Badge variant="outline" className="ml-2">
                          {r.actorType}
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>{auditActionLabel(r.action)}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {r.entityType}
                      {typeof (r.after?.name ?? r.before?.name) === "string" && `: ${String(r.after?.name ?? r.before?.name)}`}
                    </TableCell>
                  </TableRow>
                  {expanded && (
                    <TableRow className="bg-muted/40 hover:bg-muted/40">
                      <TableCell />
                      <TableCell colSpan={4}>
                        <div className="grid gap-3 py-2 md:grid-cols-2">
                          <Payload title="Before" value={r.before} />
                          <Payload title="After" value={r.after} />
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Entry {r.id}
                          {r.entityId && ` · entity ${r.entityId}`}
                          {typeof r.context?.via === "string" && ` · via ${r.context.via}`}
                          {typeof r.context?.ip === "string" && ` · IP ${r.context.ip}`}
                        </p>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {navigable && pages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Page {page} of {pages} · {total} entries
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go({ page: String(page - 1) })}>
              Previous
            </Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => go({ page: String(page + 1) })}>
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function Payload({ title, value }: { title: string; value: Record<string, unknown> | null }) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium uppercase text-muted-foreground">{title}</p>
      <pre className="max-h-64 overflow-auto rounded-md border bg-background p-2 text-xs">
        {value ? JSON.stringify(value, null, 2) : "—"}
      </pre>
    </div>
  );
}
