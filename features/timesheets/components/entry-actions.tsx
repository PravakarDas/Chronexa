"use client";

import { IconArrowsExchange, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { type EntryRefForDialog, MoveEntryDialog, VoidEntryDialog } from "./entry-dialogs";
import { type EntryFormDefaults, type EntryFormEntry, TimeEntryDialog } from "./entry-form";

/** "Record time" with optional preselected project, task and date. */
export function LogTimeButton({
  defaults,
  label = "Record time",
  variant = "default",
}: {
  defaults?: EntryFormDefaults;
  label?: string;
  variant?: "default" | "outline";
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant={variant} onClick={() => setOpen(true)}>
        <IconPlus className="size-4" aria-hidden />
        {label}
      </Button>
      <TimeEntryDialog open={open} onOpenChange={setOpen} entry={null} defaults={defaults} />
    </>
  );
}

/**
 * Edit, void and move of one entry. Each button appears only when the
 * server said the viewer may do it; the server checks again on save.
 */
export function EntryActions({
  entry,
  allowed,
  dialogRef,
}: {
  entry: EntryFormEntry | null;
  allowed: { update: boolean; void: boolean; move: boolean };
  dialogRef: EntryRefForDialog;
}) {
  const [open, setOpen] = useState<"edit" | "void" | "move" | null>(null);
  const set = (d: typeof open) => (o: boolean) => setOpen(o ? d : null);
  return (
    <div className="flex flex-wrap gap-2">
      {allowed.update && entry && (
        <Button type="button" variant="outline" onClick={() => setOpen("edit")}>
          <IconPencil className="size-4" aria-hidden />
          Edit
        </Button>
      )}
      {allowed.move && (
        <Button type="button" variant="outline" onClick={() => setOpen("move")}>
          <IconArrowsExchange className="size-4" aria-hidden />
          Move
        </Button>
      )}
      {allowed.void && (
        <Button type="button" variant="outline" onClick={() => setOpen("void")}>
          <IconTrash className="size-4" aria-hidden />
          Void
        </Button>
      )}
      {entry && <TimeEntryDialog open={open === "edit"} onOpenChange={set("edit")} entry={entry} />}
      <MoveEntryDialog open={open === "move"} onOpenChange={set("move")} entry={dialogRef} />
      <VoidEntryDialog open={open === "void"} onOpenChange={set("void")} entry={dialogRef} />
    </div>
  );
}
