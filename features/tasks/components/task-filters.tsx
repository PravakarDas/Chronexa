"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ComboOption, OptionCombobox } from "@/features/clients/components/option-combobox";
import { ALL, useUrlParams } from "@/features/projects/lib/use-url-params";
import { PRIORITIES, PRIORITY_LABELS } from "@/server/modules/projects/constants";

export interface TaskFilterOptionsData {
  statuses: { id: string; label: string; active: boolean }[];
  projects: ComboOption[];
  people: ComboOption[];
}

const DUE_OPTIONS = [
  { value: "overdue", label: "Overdue" },
  { value: "soon", label: "Due within 7 days" },
  { value: "none", label: "No due date" },
];
const ARCHIVE_OPTIONS = [
  { value: "current", label: "Current projects" },
  { value: "archived", label: "Archived projects" },
  { value: "all", label: "All, including archived" },
];
const FILTER_KEYS = ["q", "project", "status", "priority", "owner", "assignee", "due", "archive"];

/**
 * URL-driven task filters shared by the list and the board. "My tasks"
 * (owned by me or assigned to me) is the default; "Everything I can see"
 * shows the whole scope.
 */
export function TaskFilters({ options, board }: { options: TaskFilterOptionsData; board?: boolean }) {
  const { params, go, clear } = useUrlParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const who = params.get("who") === "all" ? "all" : "mine";
  const hasFilters = FILTER_KEYS.some((k) => params.has(k));

  return (
    <div className="flex flex-col gap-2 xl:flex-row xl:flex-wrap xl:items-center">
      <div className="flex rounded-md border p-0.5" role="group" aria-label="Whose tasks">
        <Button size="sm" variant={who === "mine" ? "secondary" : "ghost"} aria-pressed={who === "mine"} onClick={() => go({ who: "" })}>
          My tasks
        </Button>
        <Button size="sm" variant={who === "all" ? "secondary" : "ghost"} aria-pressed={who === "all"} onClick={() => go({ who: "all" })}>
          Everything I can see
        </Button>
      </div>
      <form
        className="flex gap-2"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          go({ q: search.trim() });
        }}
      >
        <Input
          aria-label="Search tasks"
          placeholder="Search task, code, project…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          maxLength={100}
          className="sm:w-60"
        />
        <Button type="submit" variant="outline">
          Search
        </Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {options.projects.length > 0 && (
          <OptionCombobox
            ariaLabel="Filter by project"
            value={params.get("project") ?? ""}
            onChange={(v) => go({ project: v })}
            options={options.projects}
            placeholder="All projects"
            clearLabel="All projects"
            searchPlaceholder="Search projects…"
            className="w-52"
          />
        )}
        {!board && (
          <Select value={params.get("status") ?? ALL} onValueChange={(v) => go({ status: v })}>
            <SelectTrigger aria-label="Filter by status" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All statuses</SelectItem>
              {options.statuses.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.label}
                  {!s.active && " (inactive)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Select value={params.get("priority") ?? ALL} onValueChange={(v) => go({ priority: v })}>
          <SelectTrigger aria-label="Filter by priority" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All priorities</SelectItem>
            {PRIORITIES.map((p) => (
              <SelectItem key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={params.get("due") ?? ALL} onValueChange={(v) => go({ due: v })}>
          <SelectTrigger aria-label="Filter by due date" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any due date</SelectItem>
            {DUE_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {options.people.length > 1 && (
          <>
            <OptionCombobox
              ariaLabel="Filter by owner"
              value={params.get("owner") ?? ""}
              onChange={(v) => go({ owner: v })}
              options={options.people}
              placeholder="Any owner"
              clearLabel="Any owner"
              searchPlaceholder="Search people…"
              className="w-40"
            />
            <OptionCombobox
              ariaLabel="Filter by assignee"
              value={params.get("assignee") ?? ""}
              onChange={(v) => go({ assignee: v })}
              options={options.people}
              placeholder="Any assignee"
              clearLabel="Any assignee"
              searchPlaceholder="Search people…"
              className="w-40"
            />
          </>
        )}
        {!board && (
          <Select value={params.get("archive") ?? "current"} onValueChange={(v) => go({ archive: v === "current" ? "" : v })}>
            <SelectTrigger aria-label="Filter by archive state" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ARCHIVE_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {hasFilters && (
          <Button
            variant="ghost"
            onClick={() => {
              setSearch("");
              clear(["view", "who"]);
            }}
          >
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}
