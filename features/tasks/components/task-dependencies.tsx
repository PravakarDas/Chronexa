"use client";

import { IconX } from "@tabler/icons-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { addDependencyAction, dependencyOptionsAction, removeDependencyAction } from "@/server/modules/tasks/actions";
import { MAX_TASK_DEPENDENCIES } from "@/server/modules/tasks/constants";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import { TaskStatusBadge } from "./task-badges";

export interface DependencyItem {
  dependencyId: string;
  id: string;
  code: string;
  name: string;
  status: { label: string; category: TaskStatusCategory; color: string };
  open: boolean;
}

export interface DependencyData {
  blockedBy: DependencyItem[];
  blocking: DependencyItem[];
  hiddenBlockedBy: boolean;
  hiddenBlocking: boolean;
  completionBlocked: boolean;
  canManage: boolean;
}

function Item({ d, onRemove, busy }: { d: DependencyItem; onRemove?: () => void; busy: boolean }) {
  return (
    <li className="flex items-center justify-between gap-2 py-1.5">
      <span className="min-w-0">
        <Link href={`/tasks/${d.id}`} className="hover:underline">
          <span className="font-mono text-xs text-muted-foreground">{d.code}</span> {d.name}
        </Link>
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <TaskStatusBadge label={d.status.label} color={d.status.color} category={d.status.category} />
        {onRemove && (
          <Button size="icon" variant="ghost" className="size-7" aria-label={`Remove dependency on ${d.code}`} disabled={busy} onClick={onRemove}>
            <IconX className="size-4" aria-hidden />
          </Button>
        )}
      </span>
    </li>
  );
}

/**
 * Finish-to-start dependencies of a task. "Blocked by" tasks must be
 * completed (or cancelled) before this task can be completed. The picker
 * offers only visible tasks of the same project that would not create a
 * cycle or link a task with its own ancestor or descendant.
 */
export function TaskDependencies({ taskId, data }: { taskId: string; data: DependencyData }) {
  const { run, isPending } = useServerAction();
  const [options, setOptions] = useState<{ value: string; label: string; active: boolean }[] | null>(null);
  const [choice, setChoice] = useState("");
  const full = data.blockedBy.length >= MAX_TASK_DEPENDENCIES;

  async function load() {
    if (options) return;
    const res = await dependencyOptionsAction({ taskId });
    setOptions(res.ok ? res.data.map((o) => ({ ...o, active: true })) : []);
  }

  return (
    <div className="grid gap-6 md:grid-cols-2">
      <section aria-labelledby="blocked-by-heading" className="space-y-2">
        <h3 id="blocked-by-heading" className="text-sm font-medium">
          Blocked by
        </h3>
        {data.completionBlocked && (
          <p className="text-sm text-muted-foreground">This task cannot be completed until these are closed.</p>
        )}
        {data.blockedBy.length === 0 && !data.hiddenBlockedBy ? (
          <p className="text-sm text-muted-foreground">No dependencies.</p>
        ) : (
          <ul className="divide-y">
            {data.blockedBy.map((d) => (
              <Item
                key={d.dependencyId}
                d={d}
                busy={isPending}
                onRemove={
                  data.canManage
                    ? () =>
                        run(() => removeDependencyAction({ taskId, dependencyId: d.dependencyId }), {
                          success: "Dependency removed.",
                        })
                    : undefined
                }
              />
            ))}
          </ul>
        )}
        {data.hiddenBlockedBy && (
          <p className="text-xs text-muted-foreground">It also depends on tasks you cannot see.</p>
        )}
        {data.canManage && (
          <div className="flex flex-col gap-2 sm:flex-row" onFocusCapture={() => void load()}>
            <OptionCombobox
              ariaLabel="Task this one depends on"
              value={choice}
              onChange={setChoice}
              options={options ?? []}
              placeholder={full ? `At most ${MAX_TASK_DEPENDENCIES} dependencies` : "Add a dependency…"}
              searchPlaceholder="Search tasks of this project…"
              allowClear={false}
              disabled={full}
              className="sm:w-72"
            />
            <Button
              size="sm"
              disabled={!choice || isPending || full}
              onClick={async () => {
                const res = await run(() => addDependencyAction({ taskId, predecessorTaskId: choice }), {
                  success: "Dependency added.",
                });
                if (res.ok) {
                  setChoice("");
                  setOptions(null);
                }
              }}
            >
              Add
            </Button>
          </div>
        )}
      </section>
      <section aria-labelledby="blocking-heading" className="space-y-2">
        <h3 id="blocking-heading" className="text-sm font-medium">
          Blocking
        </h3>
        {data.blocking.length === 0 && !data.hiddenBlocking ? (
          <p className="text-sm text-muted-foreground">No task waits for this one.</p>
        ) : (
          <ul className="divide-y">
            {data.blocking.map((d) => (
              <Item key={d.dependencyId} d={d} busy={isPending} />
            ))}
          </ul>
        )}
        {data.hiddenBlocking && <p className="text-xs text-muted-foreground">Tasks you cannot see also wait for it.</p>}
      </section>
    </div>
  );
}
