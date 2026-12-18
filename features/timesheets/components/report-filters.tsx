"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useUrlParams } from "@/features/projects/lib/use-url-params";
import { projectLoad, taskLoad } from "../lib/pickers";
import { AsyncCombobox } from "./async-combobox";

export interface ReportChoice {
  key: string;
  label: string;
  /** What the report is chosen by. */
  uses: readonly ("range" | "week" | "project" | "projectOptional" | "task")[];
}

/**
 * Report and its parameters, kept in the URL. The server validates every
 * value (range at most 366 days, visible project and task only).
 */
export function ReportFilters({
  reports,
  report,
  from,
  to,
  week,
  project,
  task,
  showTasks,
}: {
  reports: ReportChoice[];
  report: string;
  from: string;
  to: string;
  week: string;
  project: { id: string; label: string } | null;
  task: { id: string; label: string } | null;
  showTasks: boolean;
}) {
  const { go } = useUrlParams();
  const current = reports.find((r) => r.key === report) ?? reports[0];
  const uses = new Set(current.uses);
  return (
    <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-4">
      <div className="space-y-1">
        <Label htmlFor="r-report" className="text-xs">
          Report
        </Label>
        <Select value={current.key} onValueChange={(v) => go({ report: v })}>
          <SelectTrigger id="r-report" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {reports.map((r) => (
              <SelectItem key={r.key} value={r.key}>
                {r.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {uses.has("range") && (
        <>
          <div className="space-y-1">
            <Label htmlFor="r-from" className="text-xs">
              From
            </Label>
            <Input id="r-from" type="date" value={from} onChange={(e) => go({ from: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="r-to" className="text-xs">
              To
            </Label>
            <Input id="r-to" type="date" value={to} onChange={(e) => go({ to: e.target.value })} />
          </div>
        </>
      )}
      {uses.has("week") && (
        <div className="space-y-1">
          <Label htmlFor="r-week" className="text-xs">
            Week of
          </Label>
          <Input id="r-week" type="date" value={week} onChange={(e) => go({ week: e.target.value })} />
        </div>
      )}
      {(uses.has("project") || uses.has("projectOptional") || uses.has("task")) && (
        <div className="space-y-1">
          <Label htmlFor="r-project" className="text-xs">
            Project
          </Label>
          <AsyncCombobox
            id="r-project"
            value={project?.id ?? ""}
            selectedLabel={project?.label ?? null}
            onChange={(v) => go({ project: v, task: "" })}
            load={projectLoad("filter")}
            placeholder={uses.has("projectOptional") ? "Every project" : "Choose a project"}
            searchPlaceholder="Search projects…"
            allowClear={uses.has("projectOptional")}
            clearLabel="Every project"
          />
        </div>
      )}
      {uses.has("task") && showTasks && project && (
        <div className="space-y-1">
          <Label htmlFor="r-task" className="text-xs">
            Task
          </Label>
          <AsyncCombobox
            key={project.id}
            id="r-task"
            value={task?.id ?? ""}
            selectedLabel={task?.label ?? null}
            onChange={(v) => go({ task: v })}
            load={taskLoad(project.id)}
            placeholder="Choose a task"
            searchPlaceholder="Search tasks…"
          />
        </div>
      )}
    </div>
  );
}
