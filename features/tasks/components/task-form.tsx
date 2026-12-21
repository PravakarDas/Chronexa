"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { MarkdownEditor } from "@/features/projects/components/markdown-editor";
import { CLIENT_NOTES_MAX, PRIORITIES, PRIORITY_LABELS, VISIBILITY_LABELS } from "@/server/modules/projects/constants";
import type { ProjectPriority, RecordVisibility } from "@/server/modules/projects/schema";
import { createTaskAction, taskFormOptionsAction, updateTaskAction } from "@/server/modules/tasks/actions";
import { TASK_DESCRIPTION_MAX } from "@/server/modules/tasks/constants";
import type { TaskFormOptions } from "@/server/modules/tasks/options-service";
import { dateProblem } from "../lib/task-tree";

export const CLIENT_NOTES_HELP =
  "Information entered here is visible to authorised clients when this task is published to the Client Portal.";

/** The task being edited, as the form needs it (null: a new task). */
export interface TaskFormTask {
  id: string;
  version: number;
  name: string;
  description: string | null;
  clientNotes: string | null;
  parentTaskId: string | null;
  milestoneId: string | null;
  ownerUserId: string;
  priority: ProjectPriority;
  startDate: string | null;
  dueDate: string | null;
  visibility: RecordVisibility;
}

interface Draft {
  name: string;
  description: string;
  clientNotes: string;
  parentTaskId: string;
  milestoneId: string;
  ownerUserId: string;
  priority: ProjectPriority;
  startDate: string;
  dueDate: string;
  visibility: RecordVisibility;
}

function draftOf(t: TaskFormTask | null, defaults: { parentTaskId?: string; milestoneId?: string }): Draft {
  return {
    name: t?.name ?? "",
    description: t?.description ?? "",
    clientNotes: t?.clientNotes ?? "",
    parentTaskId: t?.parentTaskId ?? defaults.parentTaskId ?? "",
    milestoneId: t?.milestoneId ?? defaults.milestoneId ?? "",
    ownerUserId: t?.ownerUserId ?? "",
    priority: t?.priority ?? "medium",
    startDate: t?.startDate ?? "",
    dueDate: t?.dueDate ?? "",
    visibility: t?.visibility ?? "internal",
  };
}


/**
 * Create or edit a task. The choices (parents, milestones, owners) come from
 * the server, scoped to the viewer; the service re-checks every id.
 *
 * Each opening is a new editing session: the form body is mounted only
 * while the dialog is open, keyed by the project and the task (or the new
 * task's defaults), so its state starts from the task's current data (or
 * fresh defaults), switching tasks starts a new session and closing discards
 * unsaved changes. The session keeps the task as it was when it opened: a
 * refresh while editing neither resets the form nor changes the version
 * sent, so a concurrent change is reported as a conflict on save. No effect
 * copies props into state.
 */
export function TaskFormDialog({
  open,
  onOpenChange,
  projectId,
  task,
  defaults = {},
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  task: TaskFormTask | null;
  defaults?: { parentTaskId?: string; milestoneId?: string };
}) {
  const session = task ? task.id : `new:${defaults.parentTaskId ?? ""}:${defaults.milestoneId ?? ""}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        {open && (
          <TaskFormBody
            key={`${projectId}:${session}`}
            projectId={projectId}
            task={task}
            defaults={defaults}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** One editing session (mounted fresh for every opening and every task). */
function TaskFormBody({
  projectId,
  task: openedTask,
  defaults,
  onClose,
}: {
  projectId: string;
  task: TaskFormTask | null;
  defaults: { parentTaskId?: string; milestoneId?: string };
  onClose: () => void;
}) {
  const router = useRouter();
  const { run, isPending, error } = useServerAction();
  // The task as it was when this session started (its version is sent).
  const [task] = useState(openedTask);
  const [draft, setDraft] = useState<Draft>(() => draftOf(task, defaults));
  const [options, setOptions] = useState<TaskFormOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Incremented by "Try again" to reload the options after a failure.
  const [attempt, setAttempt] = useState(0);
  const taskId = task?.id ?? null;

  // Loads the choices for this session. State is set only from the
  // response, and never after this session ended or a newer load started.
  useEffect(() => {
    let live = true;
    void taskFormOptionsAction({ projectId, ...(taskId ? { taskId } : {}) }).then((res) => {
      if (!live) return;
      if (res.ok) {
        setOptions(res.data);
        setLoadError(null);
      } else {
        setLoadError(res.message);
      }
    });
    return () => {
      live = false;
    };
  }, [projectId, taskId, attempt]);

  function retry() {
    setLoadError(null);
    setAttempt((n) => n + 1);
  }

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const dates = dateProblem(draft.startDate, draft.dueDate);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (dates) return;
    const common = {
      name: draft.name,
      description: draft.description,
      parentTaskId: draft.parentTaskId,
      milestoneId: draft.milestoneId,
      priority: draft.priority,
      startDate: draft.startDate,
      dueDate: draft.dueDate,
      visibility: draft.visibility,
      ...(options?.canManageClientNotes ? { clientNotes: draft.clientNotes } : {}),
      ...(options?.canChooseOwner && draft.ownerUserId ? { ownerUserId: draft.ownerUserId } : {}),
    };
    if (task) {
      // Only changed properties are sent.
      const before = draftOf(task, {});
      const changed = Object.fromEntries(
        Object.entries(common).filter(([k, v]) => before[k as keyof Draft] !== v),
      );
      const res = await run(() => updateTaskAction({ taskId: task.id, expectedVersion: task.version, ...changed }), {
        success: "Task saved.",
      });
      if (res.ok) {
        for (const w of res.data.warnings) toast.warning(w);
        onClose();
      }
    } else {
      const res = await run(() => createTaskAction({ projectId, ...common }), { success: "Task created." });
      if (res.ok) {
        for (const w of res.data.warnings) toast.warning(w);
        onClose();
        router.push(`/tasks/${res.data.taskId}`);
      }
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>{task ? "Edit task" : "New task"}</DialogTitle>
        <DialogDescription>
          Tasks are internal unless marked client-visible. Dates are calendar dates in company time; a due date after the milestone or project
          deadline is allowed but flagged.
        </DialogDescription>
      </DialogHeader>
      {loadError && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <span>{loadError}</span>
          <Button type="button" size="sm" variant="outline" onClick={retry}>
            Try again
          </Button>
        </div>
      )}
      <div className="space-y-2">
        <Label htmlFor="task-name">Name</Label>
        <Input
          id="task-name"
          required
          maxLength={200}
          value={draft.name}
          onChange={(e) => set("name", e.target.value)}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="task-description">Description</Label>
        <MarkdownEditor
          id="task-description"
          value={draft.description}
          onChange={(v) => set("description", v)}
          maxLength={TASK_DESCRIPTION_MAX}
          rows={6}
        />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="task-parent">Parent task</Label>
          <OptionCombobox
            id="task-parent"
            value={draft.parentTaskId}
            onChange={(v) => set("parentTaskId", v)}
            options={options?.parents ?? []}
            placeholder={options ? "None (top level)" : "Loading…"}
            clearLabel="None (top level)"
            searchPlaceholder="Search tasks…"
            disabled={!options}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="task-milestone">Milestone</Label>
          <OptionCombobox
            id="task-milestone"
            value={draft.milestoneId}
            onChange={(v) => set("milestoneId", v)}
            options={options?.milestones ?? []}
            placeholder={options ? "No milestone" : "Loading…"}
            clearLabel="No milestone"
            searchPlaceholder="Search milestones…"
            disabled={!options}
          />
        </div>
        {options?.canChooseOwner && (
          <div className="space-y-2">
            <Label htmlFor="task-owner">Owner</Label>
            <OptionCombobox
              id="task-owner"
              value={draft.ownerUserId}
              onChange={(v) => set("ownerUserId", v)}
              options={options.owners}
              placeholder={task ? "Unchanged" : "Me"}
              allowClear={!task}
              clearLabel="Me"
              searchPlaceholder="Search the project team…"
            />
          </div>
        )}
        <div className="space-y-2">
          <Label htmlFor="task-priority">Priority</Label>
          <Select value={draft.priority} onValueChange={(v) => set("priority", v as ProjectPriority)}>
            <SelectTrigger id="task-priority">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRIORITIES.map((p) => (
                <SelectItem key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="task-start">Start date</Label>
          <Input id="task-start" type="date" value={draft.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="task-due">Due date</Label>
          <Input
            id="task-due"
            type="date"
            min={draft.startDate || undefined}
            value={draft.dueDate}
            aria-invalid={!!dates}
            aria-describedby={dates ? "task-due-error" : undefined}
            onChange={(e) => set("dueDate", e.target.value)}
          />
          {dates && (
            <p id="task-due-error" className="text-sm text-destructive">
              {dates}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="task-visibility">Visibility</Label>
          <Select value={draft.visibility} onValueChange={(v) => set("visibility", v as RecordVisibility)} disabled={!options?.canManageVisibility}>
            <SelectTrigger id="task-visibility">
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
          {options && !options.canManageVisibility && (
            <p className="text-xs text-muted-foreground">You do not have permission to change client visibility.</p>
          )}
        </div>
      </div>
      {options?.canManageClientNotes && (
        <div className="space-y-2 border-t pt-4">
          <Label htmlFor="task-form-client-notes">Client Notes</Label>
          <p id="task-form-client-notes-help" className="text-xs text-muted-foreground">
            {CLIENT_NOTES_HELP}
          </p>
          <MarkdownEditor
            id="task-form-client-notes"
            value={draft.clientNotes}
            onChange={(v) => set("clientNotes", v)}
            maxLength={CLIENT_NOTES_MAX}
            rows={4}
            ariaDescribedBy="task-form-client-notes-help"
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onClose()}>
          Cancel
        </Button>
        <Button type="submit" disabled={isPending || !draft.name.trim() || !!dates || !options}>
          {task ? "Save" : "Create task"}
        </Button>
      </DialogFooter>
    </form>
  );
}
