"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { changeTaskStatusAction } from "@/server/modules/tasks/actions";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import { isOpenStatus, plural } from "../lib/task-tree";
import { StatusDot } from "./task-badges";

export interface StatusChoice {
  id: string;
  label: string;
  category: TaskStatusCategory;
  color: string;
  active: boolean;
}

export interface StatusTask {
  id: string;
  code: string;
  name: string;
  version: number;
  status: { id: string; category: TaskStatusCategory };
}

/** Why moving to `to` is not offered, or null. */
export function statusRefusal(
  from: TaskStatusCategory,
  to: StatusChoice,
  can: { change: boolean; cancel: boolean },
): string | null {
  if (!can.change) return "You cannot change task statuses.";
  if (!to.active) return "This status is inactive and cannot be chosen.";
  if (!isOpenStatus(from) && !isOpenStatus(to.category)) return "Reopen the task before closing it differently.";
  if (to.category === "cancelled" && !can.cancel) return "You cannot cancel tasks.";
  return null;
}

/**
 * Runs a status change, asking what to do with open subtasks when the
 * server reports them (cancel only). Returns a dialog element to render.
 */
export function useTaskStatusChange() {
  const { run, isPending } = useServerAction();
  const [choice, setChoice] = useState<{
    task: StatusTask;
    to: StatusChoice;
    open: number;
    hidden: boolean;
  } | null>(null);

  async function change(
    task: StatusTask,
    to: StatusChoice,
    extra: { subtasks?: "keep" | "cancel"; confirmedOpenSubtasks?: number } = {},
  ) {
    const res = await run(
      () => changeTaskStatusAction({ taskId: task.id, expectedVersion: task.version, statusId: to.id, ...extra }),
      { success: `${task.code} moved to ${to.label}.` },
    );
    if (!res.ok && (res.details?.needsChoice || res.details?.needsConfirmation)) {
      setChoice({
        task,
        to,
        open: Number(res.details.openSubtasks ?? 0),
        hidden: res.details.hiddenOpenSubtasks === true,
      });
    }
    return res;
  }

  const dialog = (
    <AlertDialog open={choice !== null} onOpenChange={(o) => !o && setChoice(null)}>
      <AlertDialogContent>
        {choice && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel {choice.task.code} and its subtasks?</AlertDialogTitle>
              <AlertDialogDescription>
                {choice.open > 0
                  ? `This task has ${plural(choice.open, "open or on-hold subtask")} (deeper levels included). `
                  : ""}
                {choice.hidden
                  ? "Some of its open subtasks are not visible to you: they can only be kept open. "
                  : "Keep them open, or cancel them together with this task. "}
                Completed and cancelled subtasks are not changed.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Go back</AlertDialogCancel>
              <Button
                variant="outline"
                disabled={isPending}
                onClick={() => {
                  const c = choice;
                  setChoice(null);
                  void change(c.task, c.to, { subtasks: "keep" });
                }}
              >
                Keep subtasks open
              </Button>
              {!choice.hidden && (
                <Button
                  disabled={isPending}
                  onClick={() => {
                    const c = choice;
                    setChoice(null);
                    void change(c.task, c.to, { subtasks: "cancel", confirmedOpenSubtasks: c.open });
                  }}
                >
                  Cancel {plural(choice.open, "subtask")} too
                </Button>
              )}
            </AlertDialogFooter>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );

  return { change, dialog, isPending };
}

/** A status picker for one task (detail page). */
export function TaskStatusControl({
  task,
  statuses,
  canChange,
  canCancel,
}: {
  task: StatusTask;
  statuses: StatusChoice[];
  canChange: boolean;
  canCancel: boolean;
}) {
  const { change, dialog, isPending } = useTaskStatusChange();
  const choices = statuses.filter(
    (s) => s.id === task.status.id || !statusRefusal(task.status.category, s, { change: canChange, cancel: canCancel }),
  );
  return (
    <>
      <Select
        value={task.status.id}
        disabled={!canChange || isPending}
        onValueChange={(id) => {
          const to = statuses.find((s) => s.id === id);
          if (to && id !== task.status.id) void change(task, to);
        }}
      >
        <SelectTrigger aria-label={`Status of ${task.name}`} className="w-52">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((s) => (
            <SelectItem key={s.id} value={s.id}>
              <StatusDot color={s.color} className="mr-1" />
              {s.label}
              {!s.active && " (inactive)"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {dialog}
    </>
  );
}
