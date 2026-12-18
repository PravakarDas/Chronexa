"use client";

import { IconCheck, IconSelector } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { PickerLoad, PickerOption } from "../lib/pickers";

const DEBOUNCE_MS = 250;

interface Loaded {
  q: string;
  page: number;
  rows: PickerOption[];
  hasMore: boolean;
}

/**
 * Searchable single-select whose options come from the server one page at
 * a time (search and "Load more"). Only the latest request may update the
 * list: older responses are dropped, and typing is debounced. The selected
 * value's label comes from the parent (it was visible when chosen or the
 * server rendered it), never from a lookup of an arbitrary id.
 *
 * Remount it (key) when what it depends on changes, such as the project of
 * a task picker: a new mount starts with an empty list.
 */
export function AsyncCombobox({
  id,
  value,
  selectedLabel,
  onChange,
  load,
  placeholder,
  searchPlaceholder = "Search…",
  emptyText = "Nothing found.",
  allowClear = false,
  clearLabel = "None",
  disabled,
  invalid,
  ariaLabel,
  className,
}: {
  id?: string;
  value: string;
  selectedLabel: string | null;
  onChange: (value: string, label: string | null) => void;
  load: PickerLoad;
  placeholder: string;
  searchPlaceholder?: string;
  emptyText?: string;
  allowClear?: boolean;
  clearLabel?: string;
  disabled?: boolean;
  invalid?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      // Unmounted: drop any response still in flight.
      seq.current += 1;
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  function fetchPage(q: string, page: number) {
    const n = ++seq.current;
    setPending(true);
    setError(null);
    void load(q, page).then((res) => {
      if (n !== seq.current) return; // a newer request replaced this one
      setPending(false);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setLoaded((prev) => ({
        q,
        page,
        rows: page > 1 && prev?.q === q ? [...prev.rows, ...res.rows] : res.rows,
        hasMore: res.hasMore,
      }));
    });
  }

  function onOpenChange(next: boolean) {
    setOpen(next);
    // First opening, or the list is for another search: load page 1.
    if (next && (loaded === null || loaded.q !== text.trim())) fetchPage(text.trim(), 1);
  }

  function onSearch(v: string) {
    setText(v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => fetchPage(v.trim(), 1), DEBOUNCE_MS);
  }

  const rows = loaded?.rows ?? [];
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-invalid={invalid}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn("w-full justify-between font-normal", !value && "text-muted-foreground", className)}
        >
          <span className="truncate">{value ? (selectedLabel ?? "Selected") : placeholder}</span>
          <IconSelector className="ml-2 size-4 shrink-0 opacity-50" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) min-w-64 p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput placeholder={searchPlaceholder} value={text} onValueChange={onSearch} />
          <CommandList aria-busy={pending}>
            {error ? (
              <p role="alert" className="p-3 text-sm text-destructive">
                {error}
              </p>
            ) : (
              // cmdk's own empty state counts the "None" item; this one counts results.
              !pending &&
              loaded !== null &&
              loaded.rows.length === 0 && <p className="p-3 text-center text-sm text-muted-foreground">{emptyText}</p>
            )}
            <CommandGroup>
              {allowClear && (
                <CommandItem
                  value="__none"
                  onSelect={() => {
                    onChange("", null);
                    setOpen(false);
                  }}
                >
                  <IconCheck className={cn("mr-2 size-4", value === "" ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="text-muted-foreground">{clearLabel}</span>
                </CommandItem>
              )}
              {rows.map((o) => (
                <CommandItem
                  key={o.value}
                  value={o.value}
                  onSelect={() => {
                    onChange(o.value, o.label);
                    setOpen(false);
                  }}
                >
                  <IconCheck className={cn("mr-2 size-4", value === o.value ? "opacity-100" : "opacity-0")} aria-hidden />
                  <span className="truncate">{o.label}</span>
                  {o.hint && <span className="ml-1 text-xs text-muted-foreground">({o.hint})</span>}
                </CommandItem>
              ))}
              {loaded?.hasMore && !pending && (
                <CommandItem value="__more" onSelect={() => fetchPage(loaded.q, loaded.page + 1)}>
                  <span className="text-muted-foreground">Load more…</span>
                </CommandItem>
              )}
            </CommandGroup>
            {pending && (
              <p className="p-3 text-sm text-muted-foreground" aria-live="polite">
                Loading…
              </p>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
