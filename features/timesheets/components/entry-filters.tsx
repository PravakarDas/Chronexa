"use client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ALL, useUrlParams } from "@/features/projects/lib/use-url-params";
import { clientLoad, employeeLoad, projectLoad, taskLoad } from "../lib/pickers";
import { AsyncCombobox } from "./async-combobox";

export interface EntryFilterState {
  from: string;
  to: string;
  employee: { id: string; label: string } | null;
  client: { id: string; label: string } | null;
  project: { id: string; label: string } | null;
  task: { id: string; label: string } | null;
  mode: string;
  billing: string;
  voided: string;
}

/**
 * Filters of the "All entries" view, kept in the URL; the server applies
 * them inside the viewer's scope. Selected labels come from the server and
 * only for records the viewer can see. Pickers list visible records only.
 */
export function EntryFilters({
  state,
  showClient,
  showTasks,
  showBilling,
}: {
  state: EntryFilterState;
  showClient: boolean;
  showTasks: boolean;
  showBilling: boolean;
}) {
  const { go, clear } = useUrlParams();
  const select = (id: string, label: string, value: string, key: string, options: [string, string][]) => (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Select value={value} onValueChange={(v) => go({ [key]: v })}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([v, l]) => (
            <SelectItem key={v} value={v}>
              {l}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-4">
      <div className="space-y-1">
        <Label htmlFor="f-from" className="text-xs">
          From
        </Label>
        <Input id="f-from" type="date" value={state.from} onChange={(e) => go({ from: e.target.value })} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="f-to" className="text-xs">
          To
        </Label>
        <Input id="f-to" type="date" value={state.to} onChange={(e) => go({ to: e.target.value })} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="f-employee" className="text-xs">
          Employee
        </Label>
        <AsyncCombobox
          id="f-employee"
          value={state.employee?.id ?? ""}
          selectedLabel={state.employee?.label ?? null}
          onChange={(v) => go({ employee: v })}
          load={employeeLoad({ purpose: "filter" })}
          placeholder="Any employee"
          searchPlaceholder="Search employees…"
          allowClear
          clearLabel="Any employee"
        />
      </div>
      {showClient && (
        <div className="space-y-1">
          <Label htmlFor="f-client" className="text-xs">
            Client
          </Label>
          <AsyncCombobox
            id="f-client"
            value={state.client?.id ?? ""}
            selectedLabel={state.client?.label ?? null}
            onChange={(v) => go({ client: v })}
            load={clientLoad}
            placeholder="Any client"
            searchPlaceholder="Search clients…"
            allowClear
            clearLabel="Any client"
          />
        </div>
      )}
      <div className="space-y-1">
        <Label htmlFor="f-project" className="text-xs">
          Project
        </Label>
        <AsyncCombobox
          id="f-project"
          value={state.project?.id ?? ""}
          selectedLabel={state.project?.label ?? null}
          // A task belongs to one project: changing the project clears it.
          onChange={(v) => go({ project: v, task: "" })}
          load={projectLoad("filter")}
          placeholder="Any project"
          searchPlaceholder="Search projects…"
          allowClear
          clearLabel="Any project"
        />
      </div>
      {showTasks && state.project && (
        <div className="space-y-1">
          <Label htmlFor="f-task" className="text-xs">
            Task
          </Label>
          <AsyncCombobox
            key={state.project.id}
            id="f-task"
            value={state.task?.id ?? ""}
            selectedLabel={state.task?.label ?? null}
            onChange={(v) => go({ task: v })}
            load={taskLoad(state.project.id)}
            placeholder="Any task"
            searchPlaceholder="Search tasks…"
            allowClear
            clearLabel="Any task"
          />
        </div>
      )}
      {select("f-mode", "Mode", state.mode, "mode", [
        [ALL, "Any mode"],
        ["duration", "Duration"],
        ["sessions", "Sessions"],
      ])}
      {showBilling &&
        select("f-billing", "Billing", state.billing, "billing", [
          [ALL, "Any"],
          ["billable", "All billable"],
          ["non_billable", "Non-billable"],
          ["partial", "Split"],
        ])}
      {select("f-voided", "Status", state.voided, "voided", [
        ["exclude", "Active"],
        ["only", "Voided"],
        ["include", "Active and voided"],
      ])}
      <div className="flex items-end">
        <Button type="button" variant="ghost" onClick={() => clear(["view"])}>
          Clear filters
        </Button>
      </div>
    </div>
  );
}
