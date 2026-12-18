"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { StatusDot } from "@/features/projects/components/project-badges";
import {
  activateTaskStatusAction,
  createTaskStatusAction,
  deactivateTaskStatusAction,
  reorderTaskStatusesAction,
  setDefaultTaskStatusAction,
  updateTaskStatusAction,
} from "@/server/modules/tasks/actions";
import {
  STATUS_CATEGORIES,
  STATUS_CATEGORY_LABELS,
  STATUS_COLORS,
  type StatusColor,
} from "@/server/modules/projects/constants";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import type { TaskStatusAdminRow } from "@/server/modules/tasks/status-service";

/**
 * One row of the administration table: exactly what the service returns
 * (`listTaskStatusesForAdmin`), so the page passes its result through
 * unchanged. A type-only import: nothing server-side reaches the client.
 */
export type TaskStatusAdminRowData = TaskStatusAdminRow;

const COLOR_LABELS: Record<StatusColor, string> = {
  gray: "Grey",
  blue: "Blue",
  teal: "Teal",
  green: "Green",
  amber: "Amber",
  orange: "Orange",
  red: "Red",
  purple: "Purple",
};

function ColorSelect({ id, value, onChange, disabled }: { id: string; value: string; onChange: (v: StatusColor) => void; disabled?: boolean }) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as StatusColor)} disabled={disabled}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {STATUS_COLORS.map((c) => (
          <SelectItem key={c} value={c}>
            <StatusDot color={c} className="mr-1" />
            {COLOR_LABELS[c]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Task status administration (tasks.manage_statuses), with the rules of
 * project statuses. Categories never change after creation. The default
 * status and the last active status of a category cannot be deactivated
 * (also enforced by the database). Statuses are never deleted.
 */
export function TaskStatusAdmin({ rows }: { rows: TaskStatusAdminRowData[] }) {
  const { run, isPending, error } = useServerAction();
  const [label, setLabel] = useState("");
  const [category, setCategory] = useState<TaskStatusCategory | "">("");
  const [color, setColor] = useState<StatusColor>("gray");
  const [editing, setEditing] = useState<{ row: TaskStatusAdminRowData; label: string; color: StatusColor } | null>(null);

  const activeIn = (c: TaskStatusCategory) => rows.filter((r) => r.category === c && r.active).length;

  function move(index: number, delta: -1 | 1) {
    const ids = rows.map((r) => r.id);
    const j = index + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    run(() => reorderTaskStatusesAction({ orderedIds: ids }), { success: "Order saved." });
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Add a status</CardTitle>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-3 sm:grid-cols-[1fr_12rem_10rem_auto] sm:items-end"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!category) return;
              const res = await run(() => createTaskStatusAction({ label, category, color }), { success: "Status created." });
              if (res.ok) {
                setLabel("");
                setCategory("");
                setColor("gray");
              }
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="task-status-label">Label</Label>
              <Input id="task-status-label" value={label} maxLength={60} required onChange={(e) => setLabel(e.target.value)} disabled={isPending} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="task-status-category">Category</Label>
              <Select value={category} onValueChange={(v) => setCategory(v as TaskStatusCategory)} disabled={isPending}>
                <SelectTrigger id="task-status-category" className="w-full">
                  <SelectValue placeholder="Choose" />
                </SelectTrigger>
                <SelectContent>
                  {STATUS_CATEGORIES.map((c) => (
                    <SelectItem key={c} value={c}>
                      {STATUS_CATEGORY_LABELS[c]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="task-status-color">Colour</Label>
              <ColorSelect id="task-status-color" value={color} onChange={setColor} disabled={isPending} />
            </div>
            <Button type="submit" disabled={isPending || !label.trim() || !category}>
              Add
            </Button>
          </form>
          <p className="mt-3 text-xs text-muted-foreground">
            The category decides how a status behaves (open work, on hold, completed or cancelled) and cannot be changed
            later. New tasks start in the default status.
          </p>
          {error && !editing && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {error}
            </p>
          )}
        </CardContent>
      </Card>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-20">Order</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Category</TableHead>
              <TableHead className="hidden md:table-cell">Tasks</TableHead>
              <TableHead>State</TableHead>
              <TableHead className="text-right">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => {
              const lastActive = r.active && activeIn(r.category) <= 1;
              return (
                <TableRow key={r.id}>
                  <TableCell>
                    <div className="flex gap-1">
                      <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${r.label} up`} disabled={isPending || i === 0} onClick={() => move(i, -1)}>
                        <IconArrowUp className="size-4" aria-hidden />
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        aria-label={`Move ${r.label} down`}
                        disabled={isPending || i === rows.length - 1}
                        onClick={() => move(i, 1)}
                      >
                        <IconArrowDown className="size-4" aria-hidden />
                      </Button>
                    </div>
                  </TableCell>
                  <TableCell className="font-medium">
                    <span className="flex items-center gap-2">
                      <StatusDot color={r.color} />
                      {r.label}
                      {r.isDefault && <Badge variant="secondary">Default</Badge>}
                    </span>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{STATUS_CATEGORY_LABELS[r.category]}</TableCell>
                  <TableCell className="hidden text-muted-foreground md:table-cell">{r.taskCount}</TableCell>
                  <TableCell>
                    {r.active ? (
                      <Badge variant="outline">Active</Badge>
                    ) : (
                      <Badge variant="outline" className="border-dashed text-muted-foreground">
                        Inactive
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isPending}
                        onClick={() => setEditing({ row: r, label: r.label, color: r.color as StatusColor })}
                      >
                        Edit
                      </Button>
                      {r.category === "open" && r.active && !r.isDefault && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending}
                          onClick={() =>
                            run(() => setDefaultTaskStatusAction({ statusId: r.id, expectedVersion: r.version }), {
                              success: `${r.label} is now the default status.`,
                            })
                          }
                        >
                          Make default
                        </Button>
                      )}
                      {r.active ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending || r.isDefault || lastActive}
                          title={
                            r.isDefault
                              ? "Choose another default first."
                              : lastActive
                                ? "Every category needs an active status."
                                : undefined
                          }
                          onClick={() =>
                            run(() => deactivateTaskStatusAction({ statusId: r.id, expectedVersion: r.version }), {
                              success: `${r.label} deactivated. Tasks that have it keep it.`,
                            })
                          }
                        >
                          Deactivate
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending}
                          onClick={() =>
                            run(() => activateTaskStatusAction({ statusId: r.id, expectedVersion: r.version }), {
                              success: `${r.label} activated.`,
                            })
                          }
                        >
                          Activate
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <p className="text-xs text-muted-foreground">
        Inactive statuses stay on the tasks that have them but cannot be chosen again. Statuses are never deleted.
      </p>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent>
          {editing && (
            <form
              className="space-y-4"
              onSubmit={async (e) => {
                e.preventDefault();
                const { row } = editing;
                const res = await run(
                  () =>
                    updateTaskStatusAction({
                      statusId: row.id,
                      expectedVersion: row.version,
                      ...(editing.label !== row.label ? { label: editing.label } : {}),
                      ...(editing.color !== row.color ? { color: editing.color } : {}),
                    }),
                  { success: "Status updated." },
                );
                if (res.ok) setEditing(null);
              }}
            >
              <DialogHeader>
                <DialogTitle>Edit status</DialogTitle>
                <DialogDescription>
                  Category: {STATUS_CATEGORY_LABELS[editing.row.category]} (cannot be changed).
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="edit-status-label">Label</Label>
                <Input
                  id="edit-status-label"
                  value={editing.label}
                  maxLength={60}
                  required
                  onChange={(e) => setEditing({ ...editing, label: e.target.value })}
                  disabled={isPending}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="edit-status-color">Colour</Label>
                <ColorSelect id="edit-status-color" value={editing.color} onChange={(c) => setEditing({ ...editing, color: c })} disabled={isPending} />
              </div>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={isPending || !editing.label.trim()}>
                  Save
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
