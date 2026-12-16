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
import { PRIORITIES, PRIORITY_LABELS, STATUS_CATEGORIES, STATUS_CATEGORY_LABELS } from "@/server/modules/projects/constants";
import { ALL, useUrlParams } from "../lib/use-url-params";

export interface ProjectFilterOptions {
  statuses: { id: string; label: string; active: boolean }[];
  clients: ComboOption[];
  owners: ComboOption[];
  assignees: ComboOption[];
  zohoApplications: ComboOption[];
  marketplaces: ComboOption[];
}

const ARCHIVE_OPTIONS = [
  { value: "current", label: "Current (not archived)" },
  { value: "archived", label: "Archived" },
  { value: "all", label: "All, including archived" },
];

const DEADLINE_OPTIONS = [
  { value: "overdue", label: "Overdue" },
  { value: "week", label: "Due within 7 days" },
  { value: "month", label: "Due within 30 days" },
  { value: "none", label: "No deadline" },
];

const FILTER_KEYS = [
  "q",
  "archive",
  "status",
  "category",
  "priority",
  "client",
  "owner",
  "assignee",
  "zoho",
  "marketplace",
  "deadline",
];

/** URL-driven filters shared by the list and the Kanban board. */
export function ProjectFilters({
  options,
  board,
}: {
  options: ProjectFilterOptions;
  /** The board has a column per status and never shows archived projects. */
  board?: boolean;
}) {
  const { params, go, clear } = useUrlParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const hasFilters = FILTER_KEYS.some((k) => params.has(k));

  return (
    <div className="flex flex-col gap-2 xl:flex-row xl:flex-wrap xl:items-center">
      <form
        className="flex gap-2"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          go({ q: search.trim() });
        }}
      >
        <Input
          aria-label="Search projects"
          placeholder="Search name, code, client…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          maxLength={100}
          className="sm:w-64"
        />
        <Button type="submit" variant="outline">
          Search
        </Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {!board && (
          <>
            <Select value={params.get("archive") ?? "current"} onValueChange={(v) => go({ archive: v === "current" ? "" : v })}>
              <SelectTrigger aria-label="Filter by archive state" className="w-52">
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
            <Select value={params.get("status") ?? ALL} onValueChange={(v) => go({ status: v })}>
              <SelectTrigger aria-label="Filter by status" className="w-44">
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
            <Select value={params.get("category") ?? ALL} onValueChange={(v) => go({ category: v })}>
              <SelectTrigger aria-label="Filter by status category" className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All categories</SelectItem>
                {STATUS_CATEGORIES.map((c) => (
                  <SelectItem key={c} value={c}>
                    {STATUS_CATEGORY_LABELS[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </>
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
        <Select value={params.get("deadline") ?? ALL} onValueChange={(v) => go({ deadline: v })}>
          <SelectTrigger aria-label="Filter by deadline" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any deadline</SelectItem>
            {DEADLINE_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {options.clients.length > 0 && (
          <OptionCombobox
            ariaLabel="Filter by client"
            value={params.get("client") ?? ""}
            onChange={(v) => go({ client: v })}
            options={options.clients}
            placeholder="All clients"
            clearLabel="All clients"
            searchPlaceholder="Search clients…"
            className="w-52"
          />
        )}
        {options.owners.length > 1 && (
          <OptionCombobox
            ariaLabel="Filter by owner"
            value={params.get("owner") ?? ""}
            onChange={(v) => go({ owner: v })}
            options={options.owners}
            placeholder="All owners"
            clearLabel="All owners"
            searchPlaceholder="Search people…"
            className="w-44"
          />
        )}
        {options.assignees.length > 0 && (
          <OptionCombobox
            ariaLabel="Filter by assignee"
            value={params.get("assignee") ?? ""}
            onChange={(v) => go({ assignee: v })}
            options={options.assignees}
            placeholder="All assignees"
            clearLabel="All assignees"
            searchPlaceholder="Search people…"
            className="w-44"
          />
        )}
        {options.zohoApplications.length > 0 && (
          <OptionCombobox
            ariaLabel="Filter by Zoho application"
            value={params.get("zoho") ?? ""}
            onChange={(v) => go({ zoho: v })}
            options={options.zohoApplications}
            placeholder="All applications"
            clearLabel="All applications"
            searchPlaceholder="Search applications…"
            className="w-48"
          />
        )}
        {options.marketplaces.length > 0 && (
          <Select value={params.get("marketplace") ?? ALL} onValueChange={(v) => go({ marketplace: v })}>
            <SelectTrigger aria-label="Filter by marketplace" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All marketplaces</SelectItem>
              {options.marketplaces.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                  {!m.active && " (inactive)"}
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
              clear(["view"]);
            }}
          >
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}
