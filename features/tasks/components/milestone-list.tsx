"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import { Progress as ProgressBar } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { MarkdownView } from "@/features/projects/components/markdown";
import { MarkdownEditor } from "@/features/projects/components/markdown-editor";
import { OverdueBadge } from "@/features/projects/components/project-badges";
import { VisibilityToggle } from "@/features/projects/components/visibility-toggle";
import { VISIBILITY_LABELS } from "@/server/modules/projects/constants";
import type { RecordVisibility } from "@/server/modules/projects/schema";
import {
  changeMilestoneStatusAction,
  createMilestoneAction,
  reorderMilestonesAction,
  setMilestoneVisibilityAction,
  updateMilestoneAction,
} from "@/server/modules/tasks/actions";
import {
  MILESTONE_DESCRIPTION_MAX,
  MILESTONE_STATUS_LABELS,
} from "@/server/modules/tasks/constants";
import { type Progress, progressLabel } from "@/server/modules/tasks/progress";
import { MilestoneActivityButton } from "./milestone-activity";
import type { MilestoneStatus } from "@/server/modules/tasks/schema";

/** A milestone as serialised for the client (dates as strings). */
export interface MilestoneRowData {
  id: string;
  name: string;
  description: string | null;
  dueDate: string | null;
  status: MilestoneStatus;
  visibility: RecordVisibility;
  version: number;
  overdue: boolean;
  progress: Progress;
  /** Open tasks linked (managers only). */
  openTasks?: number;
}

type Draft = {
  name: string;
  description: string;
  dueDate: string;
  visibility: RecordVisibility;
};

const EMPTY: Draft = { name: "", description: "", dueDate: "", visibility: "internal" };

function ProgressLine({ p }: { p: Progress }) {
  return (
    <div className="space-y-1">
      {p.state === "progress" && <ProgressBar value={p.percent} aria-label={progressLabel(p)} className="h-1.5" />}
      <p className="text-xs text-muted-foreground">{progressLabel(p)}</p>
    </div>
  );
}

function StatusBadge({ status }: { status: MilestoneStatus }) {
  if (status === "open") return <Badge variant="outline">{MILESTONE_STATUS_LABELS.open}</Badge>;
  return (
    <Badge variant={status === "completed" ? "secondary" : "outline"} className={status === "cancelled" ? "border-dashed text-muted-foreground" : undefined}>
      {MILESTONE_STATUS_LABELS[status]}
    </Badge>
  );
}

/**
 * Milestones of a project (tasks.view). Managers (tasks.manage_milestones)
 * add, edit, reorder, complete, cancel and reopen them. Completing or
 * cancelling with open tasks linked asks for confirmation; the tasks stay
 * linked. Progress counts leaf tasks the viewer can see (C4).
 */
export function MilestoneList({
  projectId,
  rows,
  canManage,
  canManageVisibility,
  readOnlyReason,
  canViewActivity = false,
}: {
  projectId: string;
  rows: MilestoneRowData[];
  canManage: boolean;
  /** Also in a completed or cancelled project, where canManage is false. */
  canManageVisibility: boolean;
  readOnlyReason: string | null;
  /** tasks.view_activity: each milestone offers its Activity. */
  canViewActivity?: boolean;
}) {
  const { run, isPending, error } = useServerAction();
  const [editing, setEditing] = useState<{ row: MilestoneRowData | null; draft: Draft } | null>(null);
  const [closing, setClosing] = useState<{ row: MilestoneRowData; to: "completed" | "cancelled"; openTasks: number } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  function move(index: number, delta: -1 | 1) {
    const ids = rows.map((r) => r.id);
    const j = index + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[index], ids[j]] = [ids[j], ids[index]];
    run(() => reorderMilestonesAction({ projectId, orderedIds: ids }), { success: "Order saved." });
  }

  async function changeStatus(row: MilestoneRowData, to: MilestoneStatus, confirmedOpenTasks?: number) {
    const res = await run(
      () => changeMilestoneStatusAction({ milestoneId: row.id, expectedVersion: row.version, status: to, confirmedOpenTasks }),
      { success: to === "open" ? "Milestone reopened." : `Milestone ${to}.` },
    );
    if (!res.ok && res.details?.needsConfirmation && to !== "open") {
      // The number of open tasks changed meanwhile: confirm again.
      setClosing({ row, to, openTasks: Number(res.details.openTasks ?? 0) });
    }
  }

  function startClose(row: MilestoneRowData, to: "completed" | "cancelled") {
    const open = row.openTasks ?? 0;
    if (open > 0) setClosing({ row, to, openTasks: open });
    else void changeStatus(row, to);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const { row, draft } = editing;
    const res = row
      ? await run(
          () =>
            updateMilestoneAction({
              milestoneId: row.id,
              expectedVersion: row.version,
              ...(draft.name !== row.name ? { name: draft.name } : {}),
              ...(draft.description !== (row.description ?? "") ? { description: draft.description } : {}),
              ...(draft.dueDate !== (row.dueDate ?? "") ? { dueDate: draft.dueDate } : {}),
              ...(draft.visibility !== row.visibility ? { visibility: draft.visibility } : {}),
            }),
          { success: "Milestone updated." },
        )
      : await run(() => createMilestoneAction({ projectId, ...draft }), { success: "Milestone created." });
    if (res.ok) setEditing(null);
  }

  return (
    <div className="space-y-4">
      {readOnlyReason && (
        <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {readOnlyReason}
        </p>
      )}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle>Milestones</CardTitle>
          {canManage && (
            <Button size="sm" disabled={isPending} onClick={() => setEditing({ row: null, draft: EMPTY })}>
              Add milestone
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No milestones yet.</p>
          ) : (
            <ul className="divide-y">
              {rows.map((r, i) => (
                <li key={r.id} className="grid gap-3 py-3 md:grid-cols-[auto_1fr_14rem_auto] md:items-start">
                  {canManage ? (
                    <div className="flex gap-1">
                      <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${r.name} up`} disabled={isPending || i === 0} onClick={() => move(i, -1)}>
                        <IconArrowUp className="size-4" aria-hidden />
                      </Button>
                      <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${r.name} down`} disabled={isPending || i === rows.length - 1} onClick={() => move(i, 1)}>
                        <IconArrowDown className="size-4" aria-hidden />
                      </Button>
                    </div>
                  ) : (
                    <span className="hidden md:block" />
                  )}
                  <div className="min-w-0 space-y-1">
                    <p className="flex flex-wrap items-center gap-2 font-medium">
                      {r.name}
                      <StatusBadge status={r.status} />
                      {r.overdue && <OverdueBadge />}
                      {r.visibility === "client_visible" && <Badge variant="outline">{VISIBILITY_LABELS.client_visible}</Badge>}
                    </p>
                    <p className="text-sm text-muted-foreground">{r.dueDate ? `Due ${r.dueDate}` : "No due date"}</p>
                    {r.description && (
                      <div>
                        <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setExpanded(expanded === r.id ? null : r.id)} aria-expanded={expanded === r.id}>
                          {expanded === r.id ? "Hide description" : "Show description"}
                        </Button>
                        {expanded === r.id && <MarkdownView source={r.description} className="mt-2" />}
                      </div>
                    )}
                  </div>
                  <ProgressLine p={r.progress} />
                  {(canManage || canManageVisibility || canViewActivity) && (
                    <div className="flex flex-wrap justify-end gap-2">
                      {canViewActivity && <MilestoneActivityButton milestoneId={r.id} name={r.name} />}
                      {canManageVisibility && (
                        <VisibilityToggle
                          name={r.name}
                          visibility={r.visibility}
                          onChange={(visibility) =>
                            setMilestoneVisibilityAction({ milestoneId: r.id, expectedVersion: r.version, visibility })
                          }
                        />
                      )}
                      {canManage && (
                      <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isPending}
                        onClick={() =>
                          setEditing({
                            row: r,
                            draft: { name: r.name, description: r.description ?? "", dueDate: r.dueDate ?? "", visibility: r.visibility },
                          })
                        }
                      >
                        Edit
                      </Button>
                      {r.status === "open" ? (
                        <>
                          <Button size="sm" variant="outline" disabled={isPending} onClick={() => startClose(r, "completed")}>
                            Complete
                          </Button>
                          <Button size="sm" variant="outline" disabled={isPending} onClick={() => startClose(r, "cancelled")}>
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button size="sm" variant="outline" disabled={isPending} onClick={() => void changeStatus(r, "open")}>
                          Reopen
                        </Button>
                      )}
                      </>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="sm:max-w-2xl">
          {editing && (
            <form className="space-y-4" onSubmit={save}>
              <DialogHeader>
                <DialogTitle>{editing.row ? "Edit milestone" : "Add a milestone"}</DialogTitle>
                <DialogDescription>Milestones group the tasks of this project. They are never deleted.</DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="milestone-name">Name</Label>
                <Input
                  id="milestone-name"
                  value={editing.draft.name}
                  maxLength={200}
                  required
                  disabled={isPending}
                  onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, name: e.target.value } })}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="milestone-due">Due date</Label>
                  <Input
                    id="milestone-due"
                    type="date"
                    value={editing.draft.dueDate}
                    disabled={isPending}
                    onChange={(e) => setEditing({ ...editing, draft: { ...editing.draft, dueDate: e.target.value } })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="milestone-visibility">Visibility</Label>
                  <Select
                    value={editing.draft.visibility}
                    disabled={isPending || !canManageVisibility}
                    onValueChange={(v) => setEditing({ ...editing, draft: { ...editing.draft, visibility: v as RecordVisibility } })}
                  >
                    <SelectTrigger id="milestone-visibility" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(Object.keys(VISIBILITY_LABELS) as RecordVisibility[]).map((v) => (
                        <SelectItem key={v} value={v}>
                          {VISIBILITY_LABELS[v]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {!canManageVisibility && (
                    <p className="text-xs text-muted-foreground">You do not have permission to change client visibility.</p>
                  )}
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="milestone-description">Description</Label>
                <MarkdownEditor
                  id="milestone-description"
                  value={editing.draft.description}
                  maxLength={MILESTONE_DESCRIPTION_MAX}
                  disabled={isPending}
                  onChange={(v) => setEditing({ ...editing, draft: { ...editing.draft, description: v } })}
                />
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
                <Button type="submit" disabled={isPending || !editing.draft.name.trim()}>
                  Save
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!closing} onOpenChange={(o) => !o && setClosing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {closing?.to === "completed" ? "Complete" : "Cancel"} {closing?.row.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {closing?.openTasks === 1 ? "1 open task is" : `${closing?.openTasks} open tasks are`} still linked to this
              milestone. They stay linked and keep their status.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Go back</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                const c = closing;
                setClosing(null);
                if (c) await changeStatus(c.row, c.to, c.openTasks);
              }}
            >
              {closing?.to === "completed" ? "Complete milestone" : "Cancel milestone"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
