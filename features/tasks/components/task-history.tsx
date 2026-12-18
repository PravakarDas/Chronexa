import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatUtc } from "@/features/access/lib/labels";
import { formatDate } from "@/features/projects/lib/format";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import { TaskStatusBadge } from "./task-badges";

export interface StatusHistoryRow {
  id: string;
  changedAt: string;
  changedByName: string | null;
  fromLabel: string | null;
  fromCategory: TaskStatusCategory | null;
  toLabel: string;
  toCategory: TaskStatusCategory;
  /** The due date when the change happened (on-time reporting). */
  dueDate: string | null;
}

/** Status history of a task, newest first, with the due date at the time. */
export function TaskStatusHistory({ rows }: { rows: StatusHistoryRow[] }) {
  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-48">When</TableHead>
            <TableHead>Change</TableHead>
            <TableHead>By</TableHead>
            <TableHead>Due date then</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && (
            <TableRow>
              <TableCell colSpan={4} className="h-16 text-center text-muted-foreground">
                No status changes recorded.
              </TableCell>
            </TableRow>
          )}
          {rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell className="whitespace-nowrap text-sm">{formatUtc(r.changedAt)}</TableCell>
              <TableCell className="text-sm">
                <span className="flex flex-wrap items-center gap-1">
                  {r.fromLabel && r.fromCategory ? (
                    <>
                      <TaskStatusBadge label={r.fromLabel} color="gray" category={r.fromCategory} /> →
                    </>
                  ) : (
                    <span className="text-muted-foreground">Created as</span>
                  )}
                  <TaskStatusBadge label={r.toLabel} color="gray" category={r.toCategory} />
                </span>
              </TableCell>
              <TableCell className="text-sm">{r.changedByName ?? "—"}</TableCell>
              <TableCell className="text-sm">{formatDate(r.dueDate)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
