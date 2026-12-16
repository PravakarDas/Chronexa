"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  archiveReferenceItemAction,
  createReferenceItemAction,
  restoreReferenceItemAction,
  setReferenceItemActiveAction,
  updateReferenceItemAction,
} from "@/server/modules/reference-data/actions";

export interface ReferenceItemData {
  id: string;
  label: string;
  description: string | null;
  sortOrder: number;
  isActive: boolean;
  archived: boolean;
  version: number;
}

type Editing = { mode: "add" } | { mode: "edit"; item: ReferenceItemData } | null;

export function ReferenceItemsTable({
  category,
  singular,
  description,
  items,
  canManage,
}: {
  category: string;
  singular: string;
  description: string;
  items: ReferenceItemData[];
  canManage: boolean;
}) {
  const { run, isPending } = useServerAction();
  const [editing, setEditing] = useState<Editing>(null);

  const status = (i: ReferenceItemData) =>
    i.archived ? (
      <Badge variant="outline" className="border-dashed text-muted-foreground">
        Archived
      </Badge>
    ) : (
      <Badge variant={i.isActive ? "secondary" : "outline"} className={i.isActive ? undefined : "text-muted-foreground"}>
        {i.isActive ? "Active" : "Inactive"}
      </Badge>
    );

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          {description} Inactive or archived options stay on the records that already use them but cannot be chosen
          again. Nothing is deleted.
        </p>
        {canManage && <Button onClick={() => setEditing({ mode: "add" })}>Add {singular.toLowerCase()}</Button>}
      </div>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="hidden md:table-cell">Description</TableHead>
              <TableHead className="w-20">Order</TableHead>
              <TableHead>Status</TableHead>
              {canManage && (
                <TableHead className="w-64">
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  Nothing configured yet.
                </TableCell>
              </TableRow>
            )}
            {items.map((i) => (
              <TableRow key={i.id}>
                <TableCell className="font-medium">{i.label}</TableCell>
                <TableCell className="hidden text-muted-foreground md:table-cell">{i.description ?? "—"}</TableCell>
                <TableCell>{i.sortOrder}</TableCell>
                <TableCell>{status(i)}</TableCell>
                {canManage && (
                  <TableCell className="text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {i.archived ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isPending}
                          onClick={() =>
                            run(() => restoreReferenceItemAction({ id: i.id, expectedVersion: i.version }), {
                              success: "Restored as inactive.",
                            })
                          }
                        >
                          Restore
                        </Button>
                      ) : (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => setEditing({ mode: "edit", item: i })}>
                            Edit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            onClick={() =>
                              run(
                                () =>
                                  setReferenceItemActiveAction({
                                    id: i.id,
                                    expectedVersion: i.version,
                                    active: !i.isActive,
                                  }),
                                { success: i.isActive ? "Deactivated." : "Activated." },
                              )
                            }
                          >
                            {i.isActive ? "Deactivate" : "Activate"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            onClick={() =>
                              run(() => archiveReferenceItemAction({ id: i.id, expectedVersion: i.version }), {
                                success: "Archived.",
                              })
                            }
                          >
                            Archive
                          </Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ItemDialog
        key={editing ? (editing.mode === "edit" ? editing.item.id : "add") : "closed"}
        category={category}
        singular={singular}
        editing={editing}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}

function ItemDialog({
  category,
  singular,
  editing,
  onClose,
}: {
  category: string;
  singular: string;
  editing: Editing;
  onClose: () => void;
}) {
  const { run, isPending, error, clearError } = useServerAction();
  const initial = editing?.mode === "edit" ? editing.item : null;
  const [label, setLabel] = useState(initial?.label ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [sortOrder, setSortOrder] = useState(String(initial?.sortOrder ?? 0));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const order = Number.parseInt(sortOrder || "0", 10);
    const common = { label, description, sortOrder: Number.isFinite(order) ? order : 0 };
    const res =
      editing.mode === "add"
        ? await run(() => createReferenceItemAction({ category, ...common }), { success: `${singular} added.` })
        : await run(
            () => updateReferenceItemAction({ id: editing.item.id, expectedVersion: editing.item.version, ...common }),
            { success: `${singular} updated.` },
          );
    if (res.ok) onClose();
  }

  return (
    <Dialog open={!!editing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>
              {editing?.mode === "edit" ? "Edit" : "Add"} {singular.toLowerCase()}
            </DialogTitle>
            <DialogDescription>Names must be unique within this list.</DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ref-label">Name</Label>
              <Input
                id="ref-label"
                value={label}
                onChange={(e) => {
                  clearError();
                  setLabel(e.target.value);
                }}
                maxLength={100}
                autoComplete="off"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ref-description">Description (optional)</Label>
              <Textarea
                id="ref-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={500}
                rows={2}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ref-order">Sort order</Label>
              <Input
                id="ref-order"
                type="number"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value)}
                className="w-32"
              />
              <p className="text-xs text-muted-foreground">Lower numbers are listed first.</p>
            </div>
          </div>
          {error && (
            <p role="alert" className="mb-4 text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
