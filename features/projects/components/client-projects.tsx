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
import { formatDate } from "../lib/format";
import { ArchivedBadge, OverdueBadge, PriorityBadge, ProjectStatusBadge } from "./project-badges";
import type { ProjectRowData } from "./projects-table";

/**
 * A client's projects on the client page: only projects inside the
 * viewer's projects.view scope (the same service as the project list).
 */
export function ClientProjects({
  clientId,
  rows,
  total,
  canCreate,
}: {
  clientId: string;
  rows: ProjectRowData[];
  total: number;
  /** projects.create and the client accepts new projects. */
  canCreate: boolean;
}) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {total === 0
            ? "No projects you can see."
            : `${total} project${total === 1 ? "" : "s"} you can see${total > rows.length ? `; the ${rows.length} most recently updated are shown` : ""}.`}
        </p>
        <div className="flex gap-2">
          {total > rows.length && (
            <Button asChild size="sm" variant="outline">
              <Link href={`/projects?client=${clientId}&archive=all`}>View all</Link>
            </Button>
          )}
          {canCreate && (
            <Button asChild size="sm">
              <Link href={`/projects/new?clientId=${clientId}`}>New project</Link>
            </Button>
          )}
        </div>
      </div>
      {rows.length > 0 && (
        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Code</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Priority</TableHead>
                <TableHead className="hidden md:table-cell">Deadline</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="whitespace-nowrap font-mono text-xs">{r.code}</TableCell>
                  <TableCell className="font-medium">
                    <Link href={`/projects/${r.id}`} className="hover:underline">
                      {r.name}
                    </Link>
                    {r.archived && (
                      <span className="ml-2">
                        <ArchivedBadge />
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <ProjectStatusBadge label={r.status.label} color={r.status.color} category={r.status.category} active={r.status.active} />
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <PriorityBadge priority={r.priority} />
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap md:table-cell">
                    <span className="flex items-center gap-2">
                      {formatDate(r.deadline)}
                      {r.overdue && <OverdueBadge />}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
