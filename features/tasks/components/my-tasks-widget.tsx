import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/features/projects/lib/format";
import { OverdueBadge, StatusDot } from "./task-badges";

export interface MyTasksData {
  today: string;
  open: number;
  overdue: number;
  dueSoon: number;
  next: {
    id: string;
    code: string;
    name: string;
    projectName: string;
    statusLabel: string;
    statusColor: string;
    dueDate: string | null;
    overdue: boolean;
  }[];
}

export interface WorkloadData {
  userId: string;
  name: string;
  open: number;
  overdue: number;
}

function Stat({ label, value, href }: { label: string; value: number; href: string }) {
  return (
    <Link
      href={href}
      className="rounded-md border p-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <p className="text-2xl font-semibold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </Link>
  );
}

/**
 * Dashboard: my open tasks, overdue and due within 7 days (company time),
 * the next tasks to look at, and the workload of the people on tasks the
 * viewer can see. Every number is inside the viewer's scope.
 */
export function MyTasksWidget({ mine, workload }: { mine: MyTasksData; workload: WorkloadData[] | null }) {
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle>My tasks</CardTitle>
          <Button asChild size="sm" variant="outline">
            <Link href="/tasks">Open my tasks</Link>
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-3 gap-2">
            <Stat label="Open" value={mine.open} href="/tasks" />
            <Stat label="Overdue" value={mine.overdue} href="/tasks?due=overdue" />
            <Stat label="Due in 7 days" value={mine.dueSoon} href="/tasks?due=soon" />
          </div>
          {mine.next.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing open. Tasks you own or are assigned to appear here.</p>
          ) : (
            <ul className="divide-y">
              {mine.next.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span className="min-w-0">
                    <Link href={`/tasks/${t.id}`} className="hover:underline">
                      <span className="font-mono text-xs text-muted-foreground">{t.code}</span> {t.name}
                    </Link>
                    <span className="block truncate text-xs text-muted-foreground">{t.projectName}</span>
                  </span>
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    <StatusDot color={t.statusColor} />
                    {t.statusLabel}
                    {t.dueDate && <span>· Due {formatDate(t.dueDate)}</span>}
                    {t.overdue && <OverdueBadge />}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">Dates in company time (today: {formatDate(mine.today)}).</p>
        </CardContent>
      </Card>
      {workload && (
        <Card>
          <CardHeader>
            <CardTitle>Workload</CardTitle>
          </CardHeader>
          <CardContent>
            {workload.length === 0 ? (
              <p className="text-sm text-muted-foreground">No open assigned tasks you can see.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Assignee</TableHead>
                    <TableHead className="text-right">Open</TableHead>
                    <TableHead className="text-right">Overdue</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {workload.map((w) => (
                    <TableRow key={w.userId}>
                      <TableCell>
                        <Link href={`/tasks?who=all&assignee=${w.userId}`} className="hover:underline">
                          {w.name}
                        </Link>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{w.open}</TableCell>
                      <TableCell className="text-right tabular-nums">{w.overdue}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <p className="mt-2 text-xs text-muted-foreground">Counts only tasks you can see, in projects that are not closed or archived.</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
