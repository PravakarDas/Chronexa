"use client";

import { IconCheck, IconSelector, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ComboOption } from "@/features/clients/components/option-combobox";

/**
 * Searchable multi-select. Inactive options are listed only when already
 * selected (they stay on the record but cannot be newly chosen).
 */
export function MultiCombobox({
  id,
  values,
  onChange,
  options,
  placeholder,
  searchPlaceholder = "Search…",
  emptyText = "Nothing found.",
  disabled,
}: {
  id?: string;
  values: string[];
  onChange: (values: string[]) => void;
  options: ComboOption[];
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.filter((o) => values.includes(o.value));
  const choosable = options.filter((o) => o.active || values.includes(o.value));

  function toggle(v: string) {
    onChange(values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);
  }

  return (
    <div className="space-y-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className={cn("w-full justify-between font-normal", selected.length === 0 && "text-muted-foreground")}
          >
            <span className="truncate">{selected.length ? `${selected.length} selected` : placeholder}</span>
            <IconSelector className="ml-2 size-4 shrink-0 opacity-50" aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) min-w-64 p-0" align="start">
          <Command>
            <CommandInput placeholder={searchPlaceholder} />
            <CommandList>
              <CommandEmpty>{emptyText}</CommandEmpty>
              <CommandGroup>
                {choosable.map((o) => (
                  <CommandItem key={o.value} value={`${o.label} ${o.value}`} onSelect={() => toggle(o.value)}>
                    <IconCheck
                      className={cn("mr-2 size-4", values.includes(o.value) ? "opacity-100" : "opacity-0")}
                      aria-hidden
                    />
                    {o.label}
                    {!o.active && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label="Selected">
          {selected.map((o) => (
            <li key={o.value}>
              <Badge variant="secondary" className="gap-1">
                {o.label}
                {!o.active && <span className="text-muted-foreground">(inactive)</span>}
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => toggle(o.value)}
                  aria-label={`Remove ${o.label}`}
                  className="rounded-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <IconX className="size-3" aria-hidden />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
