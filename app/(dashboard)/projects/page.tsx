import { IconLayoutKanban, IconListDetails } from "@tabler/icons-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/features/access/components/page-header";
import { KanbanBoard, type KanbanColumnData } from "@/features/projects/components/kanban-board";
import { ProjectFilters } from "@/features/projects/components/project-filters";
import { ProjectsTable } from "@/features/projects/components/projects-table";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { PRIORITIES, STATUS_CATEGORIES } from "@/server/modules/projects/constants";
import { getKanban, listProjects, projectFilterOptions } from "@/server/modules/projects/project-service";
import {
  DEADLINE_FILTERS,
  PROJECT_ARCHIVE_FILTERS,
  PROJECT_SORTS,
} from "@/server/modules/projects/validation";

export const metadata: Metadata = { title: "Projects" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
function oneOf<T extends string>(list: readonly T[], v: string | undefined): T | undefined {
  return v && (list as readonly string[]).includes(v) ? (v as T) : undefined;
}
function id(v: string | undefined) {
  return v && UUID.test(v) ? v : undefined;
}

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("projects.view");
  const board = first(sp.view) === "board";

  // Filters shared by the list and the board. Invalid values are ignored.
  const filters = {
    search: first(sp.q)?.slice(0, 100) || undefined,
    clientId: id(first(sp.client)),
    priority: oneOf(PRIORITIES, first(sp.priority)),
    ownerUserId: id(first(sp.owner)),
    assigneeUserId: id(first(sp.assignee)),
    zohoApplicationId: id(first(sp.zoho)),
    marketplaceId: id(first(sp.marketplace)),
    deadline: oneOf(DEADLINE_FILTERS, first(sp.deadline)),
  };
  const options = await projectFilterOptions(actor);
  const canViewClients = can(actor, "clients.view");

  const header = (
    <PageHeader
      title="Projects"
      description={
        grant.scope === "all"
          ? "All client projects."
          : grant.scope === "assigned"
            ? "Projects you own or are assigned to."
            : "Projects you own."
      }
    >
      <div className="flex flex-wrap gap-2">
        <div className="flex rounded-md border p-0.5" role="group" aria-label="View">
          <Button asChild size="sm" variant={board ? "ghost" : "secondary"}>
            <Link href="/projects" aria-current={board ? undefined : "page"}>
              <IconListDetails className="size-4" aria-hidden />
              List
            </Link>
          </Button>
          <Button asChild size="sm" variant={board ? "secondary" : "ghost"}>
            <Link href="/projects?view=board" aria-current={board ? "page" : undefined}>
              <IconLayoutKanban className="size-4" aria-hidden />
              Board
            </Link>
          </Button>
        </div>
        {can(actor, "projects.create") && (
          <Button asChild>
            <Link href="/projects/new">New project</Link>
          </Button>
        )}
      </div>
    </PageHeader>
  );

  if (board) {
    const query = Object.fromEntries(
      Object.entries(filters).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    const data = await getKanban(actor, query);
    return (
      <div className="space-y-4">
        {header}
        <ProjectFilters options={options} board />
        <p className="text-sm text-muted-foreground">
          Archived projects are not shown. Drag a card, or use its menu, to change the status.
        </p>
        <KanbanBoard
          initialColumns={data.columns as KanbanColumnData[]}
          allowed={data.allowed}
          today={data.today}
          query={query}
          canEditReason={canField(actor, "projects", "internal_notes", "edit")}
        />
      </div>
    );
  }

  const page = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const data = await listProjects(actor, {
    ...filters,
    archive: oneOf(PROJECT_ARCHIVE_FILTERS, first(sp.archive)),
    statusId: id(first(sp.status)),
    category: oneOf(STATUS_CATEGORIES, first(sp.category)),
    sort: oneOf(PROJECT_SORTS, first(sp.sort)),
    dir: first(sp.dir) === "asc" ? "asc" : "desc",
    page,
  });

  return (
    <div className="space-y-4">
      {header}
      {!!data.inactiveOwnerCount && (
        <p role="alert" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          {data.inactiveOwnerCount === 1
            ? "1 project has an inactive owner."
            : `${data.inactiveOwnerCount} projects have an inactive owner.`}{" "}
          Choose an active owner on each; until then no task can be created or reopened there.
        </p>
      )}
      <ProjectFilters options={options} />
      <ProjectsTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        canViewClients={canViewClients}
      />
    </div>
  );
}
