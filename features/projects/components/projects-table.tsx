"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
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
import type { ProjectPriority, ProjectStatusCategory } from "@/server/modules/projects/schema";
import { formatDate } from "../lib/format";
import { useUrlParams } from "../lib/use-url-params";
import {
  ArchivedBadge,
  HiddenClient,
  OverdueBadge,
  PriorityBadge,
  ProjectStatusBadge,
} from "./project-badges";

/** A list row as sent by the server. `client` is null when the viewer cannot see it. */
export interface ProjectRowData {
  id: string;
  code: string;
  name: string;
  client: { id: string; code: string; name: string } | null;
  status: { id: string; label: string; category: ProjectStatusCategory; color: string; active: boolean };
  priority: ProjectPriority;
  ownerName: string | null;
  plannedStartDate: string | null;
  deadline: string | null;
  overdue: boolean;
  archived: boolean;
}

export function ProjectsTable({
  rows,
  total,
  page,
  pageSize,
  canViewClients,
}: {
  rows: ProjectRowData[];
  total: number;
  page: number;
  pageSize: number;
  /** The viewer holds clients.view (client names link to client pages). */
  canViewClients: boolean;
}) {
  const { params, go } = useUrlParams();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const sort = params.get("sort") ?? "updatedAt";
  const dir = params.get("dir") === "asc" ? "asc" : "desc";
  const filtered = [...params.keys()].some((k) => !["view", "page", "sort", "dir"].includes(k));

  const sortHeader = (key: string, label: string) => {
    const active = sort === key;
    return (
      <button
        type="button"
        onClick={() => go({ sort: key, dir: active && dir === "asc" ? "desc" : "asc" })}
        className="inline-flex items-center gap-1 font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Sort by ${label}${active ? (dir === "asc" ? ", currently ascending" : ", currently descending") : ""}`}
      >
        {label}
        {active && (dir === "asc" ? <IconArrowUp className="size-3" aria-hidden /> : <IconArrowDown className="size-3" aria-hidden />)}
      </button>
    );
  };
  const ariaSort = (key: string) => (sort === key ? (dir === "asc" ? "ascending" : "descending") : undefined);

  return (
    <div className="space-y-4">
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead aria-sort={ariaSort("code")}>{sortHeader("code", "Code")}</TableHead>
              <TableHead aria-sort={ariaSort("name")}>{sortHeader("name", "Name")}</TableHead>
              <TableHead className="hidden md:table-cell" aria-sort={ariaSort("client")}>
                {sortHeader("client", "Client")}
              </TableHead>
              <TableHead aria-sort={ariaSort("status")}>{sortHeader("status", "Status")}</TableHead>
              <TableHead className="hidden lg:table-cell" aria-sort={ariaSort("priority")}>
                {sortHeader("priority", "Priority")}
              </TableHead>
              <TableHead className="hidden lg:table-cell">Owner</TableHead>
              <TableHead className="hidden md:table-cell" aria-sort={ariaSort("deadline")}>
                {sortHeader("deadline", "Deadline")}
              </TableHead>
              <TableHead className="w-20">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  {filtered ? "No projects match these filters." : "No projects yet."}
                </TableCell>
              </TableRow>
            )}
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
                <TableCell className="hidden md:table-cell">
                  {r.client ? (
                    canViewClients ? (
                      <Link href={`/clients/${r.client.id}`} className="text-muted-foreground hover:underline">
                        {r.client.name}
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">{r.client.name}</span>
                    )
                  ) : (
                    <HiddenClient />
                  )}
                </TableCell>
                <TableCell>
                  <ProjectStatusBadge label={r.status.label} color={r.status.color} category={r.status.category} active={r.status.active} />
                </TableCell>
                <TableCell className="hidden lg:table-cell">
                  <PriorityBadge priority={r.priority} />
                </TableCell>
                <TableCell className="hidden text-muted-foreground lg:table-cell">{r.ownerName ?? "—"}</TableCell>
                <TableCell className="hidden whitespace-nowrap md:table-cell">
                  <span className="flex items-center gap-2">
                    {formatDate(r.deadline)}
                    {r.overdue && <OverdueBadge />}
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/projects/${r.id}`} aria-label={`View ${r.name}`}>
                      View
                    </Link>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          {total} project{total === 1 ? "" : "s"}
          {pages > 1 && ` · page ${page} of ${pages}`}
        </span>
        {pages > 1 && (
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
