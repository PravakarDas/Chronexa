"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { type ComboOption, OptionCombobox } from "@/features/clients/components/option-combobox";
import { ArchivedBadge, HiddenClient } from "@/features/projects/components/project-badges";
import { formatDate } from "@/features/projects/lib/format";
import { useUrlParams } from "@/features/projects/lib/use-url-params";
import { PRIORITIES, PRIORITY_LABELS } from "@/server/modules/projects/constants";
import type { ProjectPriority } from "@/server/modules/projects/schema";
import {
  bulkAssignAction,
  bulkChangeMilestoneAction,
  bulkChangePriorityAction,
  bulkChangeStatusAction,
  taskFormOptionsAction,
} from "@/server/modules/tasks/actions";
import type { ActionResult } from "@/server/core/action-result";
import { BULK_TASK_LIMIT } from "@/server/modules/tasks/constants";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import { plural, togglePage, toggleSelection } from "../lib/task-tree";
import { DueSoonBadge, OverdueBadge, PriorityBadge, StatusDot, TaskStatusBadge } from "./task-badges";

/** A list row as sent by the server (`client` null when hidden). */
export interface TaskRowData {
  id: string;
  code: string;
  name: string;
  project: { id: string; code: string; name: string };
  client: { id: string; code: string; name: string } | null;
  milestone: { id: string; name: string } | null;
  status: { id: string; label: string; category: TaskStatusCategory; color: string; active: boolean };
  priority: ProjectPriority;
  ownerName: string | null;
  dueDate: string | null;
  overdue: boolean;
  dueSoon: boolean;
  archived: boolean;
  /** The task's version when the page was rendered (bulk changes send it). */
  version: number;
}

export interface BulkAllowed {
  changeStatus: boolean;
  update: boolean;
  assign: boolean;
}

export function TasksTable({
  rows,
  total,
  page,
  pageSize,
  mine,
  statuses,
  people,
  bulk,
}: {
  rows: TaskRowData[];
  total: number;
  page: number;
  pageSize: number;
  mine: boolean;
  statuses: { id: string; label: string; color: string; active: boolean }[];
  people: ComboOption[];
  bulk: BulkAllowed;
}) {
  const { params, go } = useUrlParams();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const sort = params.get("sort") ?? "updatedAt";
  const dir = params.get("dir") === "asc" ? "asc" : "desc";
  const filtered = [...params.keys()].some((k) => !["view", "page", "sort", "dir", "who"].includes(k));
  const canBulk = bulk.changeStatus || bulk.update || bulk.assign;
  const pageIds = rows.filter((r) => !r.archived).map((r) => r.id);
  const allOnPage = pageIds.length > 0 && pageIds.every((id) => selected.has(id));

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
  const chosen = rows.filter((r) => selected.has(r.id));

  return (
    <div className="space-y-4">
      {canBulk && selected.size > 0 && (
        <BulkBar
          tasks={chosen}
          statuses={statuses}
          people={people}
          allowed={bulk}
          onDone={() => setSelected(new Set())}
        />
      )}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {canBulk && (
                <TableHead className="w-10">
                  <Checkbox
                    aria-label="Select every task on this page"
                    checked={allOnPage}
                    onCheckedChange={() => setSelected(togglePage(selected, pageIds, BULK_TASK_LIMIT))}
                  />
                </TableHead>
              )}
              <TableHead aria-sort={ariaSort("code")}>{sortHeader("code", "Code")}</TableHead>
              <TableHead aria-sort={ariaSort("name")}>{sortHeader("name", "Task")}</TableHead>
              <TableHead className="hidden md:table-cell">Project</TableHead>
              <TableHead aria-sort={ariaSort("status")}>{sortHeader("status", "Status")}</TableHead>
              <TableHead className="hidden lg:table-cell" aria-sort={ariaSort("priority")}>
                {sortHeader("priority", "Priority")}
              </TableHead>
              <TableHead className="hidden lg:table-cell">Owner</TableHead>
              <TableHead className="hidden md:table-cell" aria-sort={ariaSort("dueDate")}>
                {sortHeader("dueDate", "Due")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={canBulk ? 8 : 7} className="h-24 text-center text-muted-foreground">
                  {filtered
                    ? "No tasks match these filters."
                    : mine
                      ? "You have no tasks. Tasks you own or are assigned to appear here."
                      : "No tasks yet."}
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.id} data-state={selected.has(r.id) ? "selected" : undefined}>
                {canBulk && (
                  <TableCell>
                    <Checkbox
                      aria-label={`Select ${r.code}`}
                      disabled={r.archived}
                      checked={selected.has(r.id)}
                      onCheckedChange={() => setSelected(toggleSelection(selected, r.id, BULK_TASK_LIMIT))}
                    />
                  </TableCell>
                )}
                <TableCell className="whitespace-nowrap font-mono text-xs">{r.code}</TableCell>
                <TableCell className="font-medium">
                  <Link href={`/tasks/${r.id}`} className="hover:underline">
                    {r.name}
                  </Link>
                  {r.archived && (
                    <span className="ml-2">
                      <ArchivedBadge />
                    </span>
                  )}
                  {r.milestone && <p className="text-xs font-normal text-muted-foreground">{r.milestone.name}</p>}
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  <Link href={`/projects/${r.project.id}`} className="text-muted-foreground hover:underline">
                    {r.project.name}
                  </Link>
                  <p className="text-xs text-muted-foreground">{r.client ? r.client.name : <HiddenClient />}</p>
                </TableCell>
                <TableCell>
                  <TaskStatusBadge label={r.status.label} color={r.status.color} category={r.status.category} active={r.status.active} />
                </TableCell>
                <TableCell className="hidden lg:table-cell">
                  <PriorityBadge priority={r.priority} />
                </TableCell>
                <TableCell className="hidden text-muted-foreground lg:table-cell">{r.ownerName ?? "—"}</TableCell>
                <TableCell className="hidden whitespace-nowrap md:table-cell">
                  <span className="flex items-center gap-2">
                    {formatDate(r.dueDate)}
                    {r.overdue ? <OverdueBadge /> : r.dueSoon ? <DueSoonBadge /> : null}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          {plural(total, "task")}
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

/**
 * Bulk actions on the selected tasks (at most 100). All or nothing: the
 * server checks every task under lock and rolls everything back on the
 * first refusal, naming that task.
 */
function BulkBar({
  tasks,
  statuses,
  people,
  allowed,
  onDone,
}: {
  tasks: TaskRowData[];
  statuses: { id: string; label: string; color: string; active: boolean }[];
  people: ComboOption[];
  allowed: BulkAllowed;
  onDone: () => void;
}) {
  const { run, isPending } = useServerAction();
  const router = useRouter();
  const [assignee, setAssignee] = useState("");
  const [milestones, setMilestones] = useState<ComboOption[] | null>(null);
  const [milestone, setMilestone] = useState("");
  // Each task with the version shown: the server refuses everything when
  // one of them has changed since.
  const selection = tasks.map((t) => ({ taskId: t.id, expectedVersion: t.version }));
  const projects = new Set(tasks.map((t) => t.project.id));
  const oneProject = projects.size === 1 ? [...projects][0] : null;

  async function apply<T extends { changed: number; unchanged: number }>(
    action: () => Promise<ActionResult<T>>,
  ) {
    const res = await run(action);
    if (res.ok) {
      const { changed, unchanged } = res.data;
      toast.success(`${plural(changed, "task")} changed${unchanged ? `, ${unchanged} already up to date` : ""}.`);
      onDone();
    } else if (res.details?.refresh) {
      // Stale selection: nothing changed. Reload the rows (new versions);
      // the selection is kept so the user can review and try again.
      router.refresh();
    }
  }

  return (
    <section aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-2">
      <span className="px-1 text-sm font-medium">{plural(tasks.length, "task")} selected</span>
      {allowed.changeStatus && (
        <Select onValueChange={(statusId) => void apply(() => bulkChangeStatusAction({ tasks: selection, statusId }))} disabled={isPending}>
          <SelectTrigger aria-label="Set the status of the selected tasks" className="w-40">
            <SelectValue placeholder="Set status" />
          </SelectTrigger>
          <SelectContent>
            {statuses
              .filter((s) => s.active)
              .map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  <StatusDot color={s.color} className="mr-1" />
                  {s.label}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      )}
      {allowed.update && (
        <Select
          onValueChange={(priority) => void apply(() => bulkChangePriorityAction({ tasks: selection, priority }))}
          disabled={isPending}
        >
          <SelectTrigger aria-label="Set the priority of the selected tasks" className="w-36">
            <SelectValue placeholder="Set priority" />
          </SelectTrigger>
          <SelectContent>
            {PRIORITIES.map((p) => (
              <SelectItem key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {allowed.assign && people.length > 0 && (
        <span className="flex items-center gap-1">
          <OptionCombobox
            ariaLabel="Employee to assign to the selected tasks"
            value={assignee}
            onChange={setAssignee}
            options={people}
            placeholder="Assign…"
            allowClear={false}
            searchPlaceholder="Search people…"
            className="w-40"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!assignee || isPending}
            onClick={() => void apply(() => bulkAssignAction({ tasks: selection, userId: assignee }))}
          >
            Assign
          </Button>
        </span>
      )}
      {allowed.update && oneProject && (
        <span
          className="flex items-center gap-1"
          onFocusCapture={async () => {
            if (milestones) return;
            const res = await taskFormOptionsAction({ projectId: oneProject });
            setMilestones(res.ok ? res.data.milestones : []);
          }}
        >
          <OptionCombobox
            ariaLabel="Milestone for the selected tasks"
            value={milestone}
            onChange={setMilestone}
            options={milestones ?? []}
            placeholder="Milestone…"
            clearLabel="No milestone"
            searchPlaceholder="Search milestones…"
            className="w-40"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={isPending || milestones === null}
            onClick={() => void apply(() => bulkChangeMilestoneAction({ tasks: selection, milestoneId: milestone || null }))}
          >
            {milestone ? "Set milestone" : "Clear milestone"}
          </Button>
        </span>
      )}
      <Button size="sm" variant="ghost" onClick={onDone}>
        Clear selection
      </Button>
    </section>
  );
}
