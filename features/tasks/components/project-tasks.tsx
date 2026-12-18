"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress as ProgressBar } from "@/components/ui/progress";
import { formatDate } from "@/features/projects/lib/format";
import { type Progress, progressLabel } from "@/server/modules/tasks/progress";
import { buildTaskTree, flattenTree, plural } from "../lib/task-tree";
import { DueSoonBadge, OverdueBadge, PriorityBadge, TaskStatusBadge } from "./task-badges";
import { TaskFormDialog } from "./task-form";
import type { TaskRowData } from "./tasks-table";

export interface ProjectTaskRow extends TaskRowData {
  parentTaskId: string | null;
}

/**
 * The project's Tasks tab: leaf-task progress, the task tree (or a flat
 * list) and task creation. Only tasks the viewer can see are listed and
 * counted; a task whose parent is hidden is shown at the top level.
 */
export function ProjectTasks({
  projectId,
  rows,
  truncated,
  canCreate,
  progress,
  readOnlyReason,
}: {
  projectId: string;
  rows: ProjectTaskRow[];
  truncated: boolean;
  canCreate: boolean;
  progress: Progress;
  readOnlyReason: string | null;
}) {
  const [view, setView] = useState<"tree" | "list">("tree");
  const [creating, setCreating] = useState(false);
  const tree = useMemo(() => flattenTree(buildTaskTree(rows)), [rows]);
  const shown = view === "tree" ? tree : rows.map((r) => ({ ...r, depth: 0 }));

  return (
    <div className="space-y-4">
      {readOnlyReason && (
        <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {readOnlyReason}
        </p>
      )}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>Tasks</CardTitle>
          <div className="flex flex-wrap gap-2">
            <div className="flex rounded-md border p-0.5" role="group" aria-label="Layout">
              <Button size="sm" variant={view === "tree" ? "secondary" : "ghost"} aria-pressed={view === "tree"} onClick={() => setView("tree")}>
                Tree
              </Button>
              <Button size="sm" variant={view === "list" ? "secondary" : "ghost"} aria-pressed={view === "list"} onClick={() => setView("list")}>
                List
              </Button>
            </div>
            <Button asChild size="sm" variant="outline">
              <Link href={`/tasks?who=all&project=${projectId}&view=board`}>Board</Link>
            </Button>
            {canCreate && (
              <Button size="sm" onClick={() => setCreating(true)}>
                New task
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            {progress.state === "progress" && (
              <ProgressBar value={progress.percent} aria-label={progressLabel(progress)} className="h-2" />
            )}
            <p className="text-sm text-muted-foreground">
              {progressLabel(progress)} · counted from tasks without subtasks
            </p>
          </div>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {canCreate ? "No tasks yet. Create the first one." : "No tasks you can see."}
            </p>
          ) : (
            <ul className="divide-y rounded-md border" aria-label={view === "tree" ? "Task tree" : "Tasks"}>
              {shown.map((r) => (
                <li
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                  style={{ paddingLeft: `${0.75 + r.depth * 1.25}rem` }}
                >
                  <span className="min-w-0">
                    {r.depth > 0 && (
                      <span aria-hidden className="mr-1 text-muted-foreground">
                        └
                      </span>
                    )}
                    <Link href={`/tasks/${r.id}`} className="hover:underline">
                      <span className="font-mono text-xs text-muted-foreground">{r.code}</span> {r.name}
                    </Link>
                    {r.depth > 0 && <span className="sr-only"> (subtask, level {r.depth + 1})</span>}
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    {r.ownerName && <span className="text-xs text-muted-foreground">{r.ownerName}</span>}
                    {r.dueDate && <span className="text-xs text-muted-foreground">Due {formatDate(r.dueDate)}</span>}
                    {r.overdue ? <OverdueBadge /> : r.dueSoon ? <DueSoonBadge /> : null}
                    <PriorityBadge priority={r.priority} />
                    <TaskStatusBadge label={r.status.label} color={r.status.color} category={r.status.category} active={r.status.active} />
                  </span>
                </li>
              ))}
            </ul>
          )}
          {truncated && (
            <p className="text-xs text-muted-foreground">
              Showing the first {plural(rows.length, "task")}. Use the task list to filter the rest.
            </p>
          )}
        </CardContent>
      </Card>
      {canCreate && <TaskFormDialog open={creating} onOpenChange={setCreating} projectId={projectId} task={null} />}
    </div>
  );
}
