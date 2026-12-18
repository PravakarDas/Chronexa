"use client";

import { IconChevronDown } from "@tabler/icons-react";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  archiveProjectAction,
  changeProjectStatusAction,
  restoreProjectAction,
  setCompletionDateAction,
} from "@/server/modules/projects/actions";
import { CANCELLATION_REASON_MAX, isClosedCategory } from "@/server/modules/projects/constants";
import type { ProjectStatusCategory } from "@/server/modules/projects/schema";
import { DuplicateProjectDialog, type DuplicateDialogProps } from "./duplicate-dialog";
import { StatusDot } from "./project-badges";
import type { ProjectDetailData } from "./project-detail";

export interface StatusChoice {
  id: string;
  label: string;
  category: ProjectStatusCategory;
  color: string;
  active: boolean;
}

type Dialogs =
  | { kind: "status"; to: StatusChoice; date: string; reason: string }
  | { kind: "cascade"; to: StatusChoice; reason: string; openTasks: number; openMilestones: number }
  | { kind: "completionDate"; date: string }
  | { kind: "archive" }
  | { kind: "restore" }
  | null;

/** Status changes, completion date, archive / restore and duplicate. */
export function ProjectLifecycleActions({
  p,
  statuses,
  duplicate,
}: {
  p: ProjectDetailData;
  statuses: StatusChoice[];
  /** Duplicate dialog props when the viewer may duplicate; null otherwise. */
  duplicate: Omit<DuplicateDialogProps, "open" | "onOpenChange"> | null;
}) {
  const { run, isPending } = useServerAction();
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const a = p.allowed;
  const closed = isClosedCategory(p.status.category);
  const readOnly = p.archived || p.clientArchived;

  function why(to: StatusChoice): string | null {
    if (closed && isClosedCategory(to.category)) return "Reopen first";
    if (closed && !a.reopen) return p.clientActive ? "Not permitted" : "Client inactive";
    if (to.category === "cancelled" && !a.cancel) return "Not permitted";
    return null;
  }
  const targets = statuses.filter((s) => s.active && s.id !== p.status.id);

  async function changeStatus(
    to: StatusChoice,
    date: string,
    reason: string,
    confirmed?: { openTasks: number; openMilestones: number },
  ) {
    setDialog(null);
    const res = await run(
      () =>
        changeProjectStatusAction({
          projectId: p.id,
          expectedVersion: p.version,
          statusId: to.id,
          ...(to.category === "completed" ? { completionDate: date } : {}),
          ...(to.category === "cancelled" && p.fields.notesEdit && reason.trim() ? { cancellationReason: reason } : {}),
          ...(confirmed ? { confirmedOpenTasks: confirmed.openTasks, confirmedOpenMilestones: confirmed.openMilestones } : {}),
        }),
      { success: `Status changed to ${to.label}.` },
    );
    // Open tasks or milestones (C5): show the counts and ask to confirm the
    // cancellation together with them. Declining changes nothing.
    if (!res.ok && res.details?.needsConfirmation && to.category === "cancelled") {
      setDialog({
        kind: "cascade",
        to,
        reason,
        openTasks: Number(res.details.openTasks ?? 0),
        openMilestones: Number(res.details.openMilestones ?? 0),
      });
    }
  }

  const showStatusMenu = a.changeStatus && targets.length > 0;

  return (
    <div className="flex flex-wrap gap-2">
      {showStatusMenu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" disabled={isPending}>
              {closed ? "Reopen or change status" : "Change status"}
              <IconChevronDown className="ml-1 size-4" aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Move to</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {targets.map((s) => {
              const reason = why(s);
              return (
                <DropdownMenuItem
                  key={s.id}
                  disabled={!!reason}
                  onSelect={() => setDialog({ kind: "status", to: s, date: p.today, reason: "" })}
                >
                  <StatusDot color={s.color} className="mr-1" />
                  {s.label}
                  {reason && <span className="ml-auto pl-2 text-xs text-muted-foreground">{reason}</span>}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {a.changeStatus && p.status.category === "completed" && (
        <Button
          variant="outline"
          disabled={isPending}
          onClick={() => setDialog({ kind: "completionDate", date: p.actualCompletionDate ?? p.today })}
        >
          Edit completion date
        </Button>
      )}
      {duplicate && (
        <Button variant="outline" disabled={isPending} onClick={() => setDuplicateOpen(true)}>
          Duplicate
        </Button>
      )}
      {a.archive && (
        <Button variant="outline" disabled={isPending} onClick={() => setDialog({ kind: "archive" })}>
          Archive
        </Button>
      )}
      {a.restore && (
        <Button variant="outline" disabled={isPending} onClick={() => setDialog({ kind: "restore" })}>
          Restore
        </Button>
      )}
      {!readOnly && closed && a.changeStatus && !a.reopen && !p.clientActive && (
        <p className="w-full text-xs text-muted-foreground">Activate the client before reopening this project.</p>
      )}

      {/* Status change: completion date, cancellation reason or confirmation. */}
      <Dialog open={dialog?.kind === "status"} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          {dialog?.kind === "status" && (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                changeStatus(dialog.to, dialog.date, dialog.reason);
              }}
            >
              <DialogHeader>
                <DialogTitle>
                  {dialog.to.category === "completed"
                    ? "Complete project"
                    : dialog.to.category === "cancelled"
                      ? "Cancel project"
                      : closed
                        ? "Reopen project"
                        : "Change status"}
                </DialogTitle>
                <DialogDescription>
                  {p.name} moves from “{p.status.label}” to “{dialog.to.label}”.
                  {closed && " Its completion or cancellation details are cleared on the project and kept in its history."}
                  {dialog.to.category === "cancelled" && " Nothing is deleted; it can be reopened later by someone allowed to."}
                  {dialog.to.category === "completed" && " A project with open or on-hold tasks or open milestones cannot be completed."}
                </DialogDescription>
              </DialogHeader>
              {dialog.to.category === "completed" && (
                <div className="space-y-2">
                  <Label htmlFor="status-completion-date">Completion date</Label>
                  <Input
                    id="status-completion-date"
                    type="date"
                    required
                    max={p.today}
                    value={dialog.date}
                    onChange={(e) => setDialog({ ...dialog, date: e.target.value })}
                  />
                  <p className="text-xs text-muted-foreground">Today by default (company time). Earlier dates are allowed.</p>
                </div>
              )}
              {dialog.to.category === "cancelled" && p.fields.notesEdit && (
                <div className="space-y-2">
                  <Label htmlFor="status-cancel-reason">Reason (optional, internal)</Label>
                  <Textarea
                    id="status-cancel-reason"
                    rows={3}
                    maxLength={CANCELLATION_REASON_MAX}
                    value={dialog.reason}
                    onChange={(e) => setDialog({ ...dialog, reason: e.target.value })}
                  />
                </div>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialog(null)}>
                  Back
                </Button>
                <Button type="submit" variant={dialog.to.category === "cancelled" ? "destructive" : "default"}>
                  {dialog.to.category === "completed"
                    ? "Complete project"
                    : dialog.to.category === "cancelled"
                      ? "Cancel project"
                      : closed
                        ? "Reopen"
                        : `Move to ${dialog.to.label}`}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={dialog?.kind === "cascade"} onOpenChange={(o) => !o && setDialog(null)}>
        <AlertDialogContent>
          {dialog?.kind === "cascade" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Cancel the project and its open work?</AlertDialogTitle>
                <AlertDialogDescription>
                  {p.name} still has {plural(dialog.openTasks, "open or on-hold task")} and{" "}
                  {plural(dialog.openMilestones, "open milestone")}. Cancelling the project also cancels them, in the same
                  step. Completed and cancelled tasks and milestones are not changed, and reopening the project later does
                  not reopen them. If you go back, nothing is changed.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Go back</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    const d = dialog;
                    void changeStatus(d.to, p.today, d.reason, { openTasks: d.openTasks, openMilestones: d.openMilestones });
                  }}
                >
                  Cancel project and open work
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={dialog?.kind === "completionDate"} onOpenChange={(o) => !o && setDialog(null)}>
        <DialogContent>
          {dialog?.kind === "completionDate" && (
            <form
              className="space-y-4"
              onSubmit={async (e) => {
                e.preventDefault();
                const date = dialog.date;
                setDialog(null);
                await run(
                  () => setCompletionDateAction({ projectId: p.id, expectedVersion: p.version, completionDate: date }),
                  { success: "Completion date updated." },
                );
              }}
            >
              <DialogHeader>
                <DialogTitle>Edit completion date</DialogTitle>
                <DialogDescription>The date the work on {p.name} was completed.</DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="edit-completion-date">Completion date</Label>
                <Input
                  id="edit-completion-date"
                  type="date"
                  required
                  max={p.today}
                  value={dialog.date}
                  onChange={(e) => setDialog({ ...dialog, date: e.target.value })}
                />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialog(null)}>
                  Cancel
                </Button>
                <Button type="submit">Save</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={dialog?.kind === "archive" || dialog?.kind === "restore"}
        onOpenChange={(o) => !o && setDialog(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{dialog?.kind === "restore" ? "Restore project" : "Archive project"}</AlertDialogTitle>
            <AlertDialogDescription>
              {dialog?.kind === "restore"
                ? `${p.name} becomes editable again. Its status does not change.`
                : `${p.name} becomes read-only, including its team, links, pricing and notes, and is hidden from the default list and the board. Nothing is deleted; it can be restored later.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                const kind = dialog?.kind;
                setDialog(null);
                const input = { projectId: p.id, expectedVersion: p.version };
                if (kind === "restore") await run(() => restoreProjectAction(input), { success: "Project restored." });
                else await run(() => archiveProjectAction(input), { success: "Project archived." });
              }}
            >
              {dialog?.kind === "restore" ? "Restore" : "Archive"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {duplicate && <DuplicateProjectDialog {...duplicate} open={duplicateOpen} onOpenChange={setDuplicateOpen} />}
    </div>
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
