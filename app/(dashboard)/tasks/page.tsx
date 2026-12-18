import { IconLayoutKanban, IconListDetails } from "@tabler/icons-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/features/access/components/page-header";
import { TaskBoard, type TaskBoardColumnData } from "@/features/tasks/components/task-board";
import { TaskFilters } from "@/features/tasks/components/task-filters";
import { TasksTable } from "@/features/tasks/components/tasks-table";
import { pageParam } from "@/features/tasks/lib/task-tree";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { PRIORITIES } from "@/server/modules/projects/constants";
import { taskFilterOptions } from "@/server/modules/tasks/options-service";
import { getTaskBoard, listTasks } from "@/server/modules/tasks/task-service";
import { TASK_ARCHIVE_FILTERS, TASK_DUE_FILTERS, TASK_SORTS } from "@/server/modules/tasks/validation";

export const metadata: Metadata = { title: "Tasks" };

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

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("tasks.view");
  const board = first(sp.view) === "board";
  const mine = first(sp.who) !== "all";

  // Filters shared by the list and the board. Invalid values are ignored;
  // every id is checked again inside the viewer's scope by the services.
  const filters = {
    mine,
    search: first(sp.q)?.slice(0, 100) || undefined,
    projectId: id(first(sp.project)),
    priority: oneOf(PRIORITIES, first(sp.priority)),
    ownerUserId: id(first(sp.owner)),
    assigneeUserId: id(first(sp.assignee)),
    due: oneOf(TASK_DUE_FILTERS, first(sp.due)),
  };
  const options = await taskFilterOptions(actor);
  const viewHref = (v: "list" | "board") => {
    const q = new URLSearchParams();
    if (!mine) q.set("who", "all");
    if (v === "board") q.set("view", "board");
    const s = q.toString();
    return s ? `/tasks?${s}` : "/tasks";
  };

  const header = (
    <PageHeader
      title="Tasks"
      description={
        mine
          ? "Tasks you own or are assigned to."
          : grant.scope === "all"
            ? "Every task in projects you can see."
            : grant.scope === "assigned"
              ? "Tasks you own or are assigned to, and the tasks of your projects."
              : "Tasks you own."
      }
    >
      <div className="flex rounded-md border p-0.5" role="group" aria-label="View">
        <Button asChild size="sm" variant={board ? "ghost" : "secondary"}>
          <Link href={viewHref("list")} aria-current={board ? undefined : "page"}>
            <IconListDetails className="size-4" aria-hidden />
            List
          </Link>
        </Button>
        <Button asChild size="sm" variant={board ? "secondary" : "ghost"}>
          <Link href={viewHref("board")} aria-current={board ? "page" : undefined}>
            <IconLayoutKanban className="size-4" aria-hidden />
            Board
          </Link>
        </Button>
      </div>
    </PageHeader>
  );

  if (board) {
    const data = await getTaskBoard(actor, filters);
    return (
      <div className="space-y-4">
        {header}
        <TaskFilters options={options} board />
        <p className="text-sm text-muted-foreground">
          Tasks of archived projects are not shown. Drag a card, or use its menu, to change the status.
        </p>
        <TaskBoard initialColumns={data.columns as TaskBoardColumnData[]} canMove={data.canMove} canCancel={data.canCancel} />
      </div>
    );
  }

  const data = await listTasks(actor, {
    ...filters,
    archive: oneOf(TASK_ARCHIVE_FILTERS, first(sp.archive)),
    statusId: id(first(sp.status)),
    sort: oneOf(TASK_SORTS, first(sp.sort)),
    dir: first(sp.dir) === "asc" ? "asc" : "desc",
    page: pageParam(first(sp.page)),
  });

  return (
    <div className="space-y-4">
      {header}
      <TaskFilters options={options} />
      <TasksTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        mine={mine}
        statuses={options.statuses}
        people={options.people}
        bulk={{
          changeStatus: can(actor, "tasks.change_status"),
          update: can(actor, "tasks.update"),
          assign: can(actor, "tasks.assign"),
        }}
      />
    </div>
  );
}
