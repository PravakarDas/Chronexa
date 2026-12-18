"use client";

import { IconX } from "@tabler/icons-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { assignTaskAction, taskAssigneeOptionsAction, unassignTaskAction } from "@/server/modules/tasks/actions";
import type { AssigneeOption } from "@/server/modules/tasks/assignment-service";

export interface AssigneeData {
  assignmentId: string;
  userId: string;
  name: string;
  active: boolean;
}

/**
 * Current assignees of a task. Adding needs tasks.assign on an open task of
 * a writable project; someone off the project team can be added to it at
 * the same time only with projects.manage_assignments (the server decides).
 */
export function TaskAssignees({
  taskId,
  assignees,
  canAssign,
  canUnassign,
}: {
  taskId: string;
  assignees: AssigneeData[];
  /** May add assignees (open task, writable project, tasks.assign). */
  canAssign: boolean;
  /** May remove assignees (writable project, tasks.assign). */
  canUnassign: boolean;
}) {
  const { run, isPending } = useServerAction();
  const [options, setOptions] = useState<AssigneeOption[] | null>(null);
  const [userId, setUserId] = useState("");
  const [addToTeam, setAddToTeam] = useState(false);
  const chosen = options?.find((o) => o.value === userId);

  async function load() {
    if (options) return;
    const res = await taskAssigneeOptionsAction(taskId);
    setOptions(res.ok ? res.data : []);
  }

  async function add() {
    const res = await run(() => assignTaskAction({ taskId, userId, addToTeam: !!chosen?.notOnTeam && addToTeam }), {
      success: "Assignee added.",
    });
    if (res.ok) {
      setUserId("");
      setAddToTeam(false);
      setOptions(null);
    }
  }

  const current = new Set(assignees.map((a) => a.userId));
  return (
    <div className="space-y-3">
      {assignees.length === 0 ? (
        <p className="text-sm text-muted-foreground">No one is assigned.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {assignees.map((a) => (
            <li key={a.assignmentId}>
              <Badge variant="outline" className="gap-1">
                {a.name}
                {!a.active && <span className="text-muted-foreground">(inactive)</span>}
                {canUnassign && (
                  <button
                    type="button"
                    className="ml-1 rounded-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`Remove ${a.name}`}
                    disabled={isPending}
                    onClick={() =>
                      run(() => unassignTaskAction({ taskId, assignmentId: a.assignmentId }), {
                        success: `${a.name} removed.`,
                      })
                    }
                  >
                    <IconX className="size-3" aria-hidden />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {canAssign && (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center" onFocusCapture={() => void load()}>
          <OptionCombobox
            ariaLabel="Employee to assign"
            value={userId}
            onChange={setUserId}
            options={(options ?? [])
              .filter((o) => !current.has(o.value))
              .map((o) => ({ value: o.value, label: o.notOnTeam ? `${o.label} (not on team)` : o.label, active: true }))}
            placeholder={options ? "Choose an employee" : "Assign someone…"}
            searchPlaceholder="Search people…"
            allowClear={false}
            className="sm:w-64"
          />
          {chosen?.notOnTeam && (
            <div className="flex items-center gap-2">
              <Checkbox id="assign-add-team" checked={addToTeam} onCheckedChange={(v) => setAddToTeam(v === true)} />
              <Label htmlFor="assign-add-team" className="text-sm font-normal">
                Also add to the project team
              </Label>
            </div>
          )}
          <Button size="sm" disabled={!userId || isPending || (!!chosen?.notOnTeam && !addToTeam)} onClick={add}>
            Assign
          </Button>
        </div>
      )}
    </div>
  );
}
