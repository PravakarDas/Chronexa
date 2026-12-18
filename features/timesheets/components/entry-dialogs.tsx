"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { moveTimeEntryAction, voidTimeEntryAction } from "@/server/modules/timesheets/actions";
import { ENTRY_WARNING_LABELS, REASON_MAX } from "@/server/modules/timesheets/constants";
import { projectLoad, taskLoad } from "../lib/pickers";
import { AsyncCombobox } from "./async-combobox";

export interface EntryRefForDialog {
  id: string;
  version: number;
  projectId: string;
  summary: string;
  tasksAvailable: boolean;
}

/** Void: final, with a required reason. The entry stays in the history. */
export function VoidEntryDialog({
  open,
  onOpenChange,
  entry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entry: EntryRefForDialog;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {open && <VoidBody key={`${entry.id}:${entry.version}`} entry={entry} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function VoidBody({ entry, onClose }: { entry: EntryRefForDialog; onClose: () => void }) {
  const { run, isPending, error } = useServerAction();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!reason.trim()) {
      setProblem("Enter a reason.");
      return;
    }
    setProblem(null);
    const res = await run(
      () => voidTimeEntryAction({ entryId: entry.id, expectedVersion: entry.version, reason }),
      { success: "Time entry voided." },
    );
    if (res.ok) onClose();
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>Void time entry</DialogTitle>
        <DialogDescription>
          {entry.summary}. A voided entry no longer counts in any total and cannot be restored. It stays in the
          history.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="void-reason">Reason</Label>
        <Textarea
          id="void-reason"
          value={reason}
          maxLength={REASON_MAX}
          onChange={(e) => setReason(e.target.value)}
          aria-invalid={problem !== null}
          required
        />
      </div>
      {(problem || error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem ?? error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={isPending}>
          {isPending ? "Voiding…" : "Void entry"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Move to another project: one atomic change on the server (the entry is
 * voided and a linked replacement with the same date, duration, sessions
 * and billing allocation is created). Retrying the same move replays it.
 */
export function MoveEntryDialog({
  open,
  onOpenChange,
  entry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entry: EntryRefForDialog;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        {open && <MoveBody key={`${entry.id}:${entry.version}`} entry={entry} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function MoveBody({ entry, onClose }: { entry: EntryRefForDialog; onClose: () => void }) {
  const router = useRouter();
  const { run, isPending, error } = useServerAction();
  const [target, setTarget] = useState<{ id: string; label: string } | null>(null);
  const [task, setTask] = useState<{ id: string; label: string } | null>(null);
  const [reason, setReason] = useState("");
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const lastAttempt = useRef<{ body: string; id: string } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!target) {
      setProblem("Choose the project to move the time to.");
      return;
    }
    if (target.id === entry.projectId) {
      setProblem("Choose another project. To change the task, edit the entry instead.");
      return;
    }
    setProblem(null);
    const body = {
      entryId: entry.id,
      expectedVersion: entry.version,
      targetProjectId: target.id,
      targetTaskId: task?.id ?? null,
      reason: reason.trim() ? reason : null,
      confirmDuplicate,
    };
    const key = JSON.stringify(body);
    const requestId = lastAttempt.current?.body === key ? lastAttempt.current.id : crypto.randomUUID();
    lastAttempt.current = { body: key, id: requestId };
    const res = await run(() => moveTimeEntryAction({ requestId, ...body }), {
      success: "Time entry moved.",
      refresh: false,
    });
    if (res.ok) {
      for (const w of res.data.warnings) toast.warning(ENTRY_WARNING_LABELS[w]);
      onClose();
      // The old entry is voided; open its replacement.
      router.push(`/timesheets/entries/${res.data.entryId}`);
      return;
    }
    const w = res.details?.warnings;
    if (res.code === "CONFLICT" && Array.isArray(w) && w.includes("duplicate")) setNeedsConfirm(true);
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>Move to another project</DialogTitle>
        <DialogDescription>
          {entry.summary}. The entry is voided and a linked copy with the same date, time and billing is recorded in
          the chosen project.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-2">
        <Label htmlFor="move-project">Project</Label>
        <AsyncCombobox
          id="move-project"
          value={target?.id ?? ""}
          selectedLabel={target?.label ?? null}
          onChange={(v, label) => {
            setTarget(v ? { id: v, label: label ?? "" } : null);
            setTask(null);
          }}
          load={projectLoad("entry")}
          placeholder="Choose a project"
          searchPlaceholder="Search projects…"
        />
      </div>
      {entry.tasksAvailable && (
        <div className="space-y-2">
          <Label htmlFor="move-task">Task (optional)</Label>
          <AsyncCombobox
            key={target?.id ?? "none"}
            id="move-task"
            value={task?.id ?? ""}
            selectedLabel={task?.label ?? null}
            onChange={(v, label) => setTask(v ? { id: v, label: label ?? "" } : null)}
            load={taskLoad(target?.id ?? "")}
            placeholder={target ? "Project-level time (no task)" : "Choose a project first"}
            searchPlaceholder="Search tasks…"
            allowClear
            clearLabel="No task (project-level time)"
            disabled={!target}
          />
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="move-reason">Reason (optional)</Label>
        <Textarea id="move-reason" value={reason} maxLength={REASON_MAX} onChange={(e) => setReason(e.target.value)} />
      </div>
      {needsConfirm && (
        <div className="flex items-center gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3">
          <Checkbox id="move-dup" checked={confirmDuplicate} onCheckedChange={(c) => setConfirmDuplicate(c === true)} />
          <Label htmlFor="move-dup" className="font-normal">
            {ENTRY_WARNING_LABELS.duplicate} Move it anyway.
          </Label>
        </div>
      )}
      {(problem || error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem ?? error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Moving…" : "Move entry"}
        </Button>
      </DialogFooter>
    </form>
  );
}
