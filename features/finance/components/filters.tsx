"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type ComboOption,
  OptionCombobox,
} from "@/features/clients/components/option-combobox";
import { ALL, useUrlParams } from "@/features/projects/lib/use-url-params";
import { AsyncCombobox } from "@/features/timesheets/components/async-combobox";
import type { PickerLoad } from "@/features/timesheets/lib/pickers";
import { clientLoad, projectLoad } from "../lib/pickers";
import type { Ref } from "./ledger-forms";

export type Filter =
  | { type: "date"; name: string; label: string; value: string }
  | {
      type: "choice";
      name: string;
      label: string;
      value: string;
      /** Without `all`, one of the options is always chosen. */
      all?: string;
      options: { value: string; label: string }[];
    }
  | {
      type: "options";
      name: string;
      label: string;
      value: string;
      options: ComboOption[];
    }
  /** Text applied with Enter or on leaving the field. */
  | { type: "search"; name: string; label: string; value: string }
  | {
      type: "project" | "client" | "developer";
      name: string;
      label: string;
      value: Ref | null;
      required?: boolean;
    };

type Loads = Partial<Record<"project" | "client" | "developer", PickerLoad>>;

const FINANCE_LOADS: Loads = {
  project: projectLoad("filter"),
  client: clientLoad,
};

const noOptions: PickerLoad = async () => ({
  ok: true,
  rows: [],
  hasMore: false,
});

/**
 * Filters kept in the URL. The server validates every value and applies only
 * what the viewer may see. Any change starts again at the first page.
 */
export function Filters({
  filters,
  loads = FINANCE_LOADS,
}: {
  filters: Filter[];
  /** Options of the record pickers, limited by the server to the viewer. */
  loads?: Loads;
}) {
  const { go } = useUrlParams();
  const set = (name: string, value: string) => go({ after: "", [name]: value });
  return (
    <div
      role="group"
      aria-label="Filters"
      className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-4"
    >
      {filters.map((f) => {
        const id = `filter-${f.name}`;
        return (
          <div key={f.name} className="space-y-1">
            <Label htmlFor={id} className="text-xs">
              {f.label}
            </Label>
            {f.type === "date" ? (
              <Input
                id={id}
                type="date"
                value={f.value}
                onChange={(e) => set(f.name, e.target.value)}
              />
            ) : f.type === "search" ? (
              <Input
                key={f.value}
                id={id}
                type="search"
                autoComplete="off"
                maxLength={254}
                defaultValue={f.value}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const v = e.target.value.trim();
                  if (v !== f.value) set(f.name, v);
                }}
              />
            ) : f.type === "choice" ? (
              <Select
                value={f.value || ALL}
                onValueChange={(v) => set(f.name, v)}
              >
                <SelectTrigger id={id} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {f.all && <SelectItem value={ALL}>{f.all}</SelectItem>}
                  {f.options.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : f.type === "options" ? (
              <OptionCombobox
                id={id}
                value={f.value}
                onChange={(v) => set(f.name, v)}
                options={f.options}
                placeholder="Any"
                clearLabel="Any"
              />
            ) : (
              <AsyncCombobox
                id={id}
                value={f.value?.id ?? ""}
                selectedLabel={f.value?.label ?? null}
                onChange={(v) => set(f.name, v)}
                load={loads[f.type] ?? noOptions}
                placeholder={f.required ? "Choose one" : "Any"}
                allowClear={!f.required}
                clearLabel="Any"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
