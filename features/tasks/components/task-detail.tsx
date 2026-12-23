"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MarkdownView } from "@/features/projects/components/markdown";
import { formatDate } from "@/features/projects/lib/format";
import { HiddenClient } from "@/features/projects/components/project-badges";
import { NotesCard } from "@/features/projects/components/project-notes";
import { VisibilityToggle } from "@/features/projects/components/visibility-toggle";
import { CLIENT_NOTES_MAX, VISIBILITY_LABELS } from "@/server/modules/projects/constants";
import type { ProjectPriority, RecordVisibility } from "@/server/modules/projects/schema";
import { setTaskClientNotesAction, setTaskVisibilityAction } from "@/server/modules/tasks/actions";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";
import { DueSoonBadge, OverdueBadge, PriorityBadge, TaskStatusBadge } from "./task-badges";
import { CLIENT_NOTES_HELP, TaskFormDialog } from "./task-form";
import { type StatusChoice, TaskStatusControl } from "./task-status-control";

/** The task detail as serialised for the client (dates as ISO strings). */
export interface TaskDetailData {
  id: string;
  code: string;
  name: string;
  description: string | null;
  clientNotes: string | null;
  project: { id: string; code: string; name: string; archived: boolean; closed: boolean; ownerInactive: boolean };
  client: { id: string; code: string; name: string } | null;
  parent: { id: string; code: string; name: string } | null;
  parentHidden: boolean;
  level: number;
  milestone: { id: string; name: string; status: string; dueDate: string | null } | null;
  status: { id: string; label: string; category: TaskStatusCategory; color: string; active: boolean };
  priority: ProjectPriority;
  owner: { userId: string; name: string; active: boolean };
  startDate: string | null;
  dueDate: string | null;
  overdue: boolean;
  dueSoon: boolean;
  warnings: string[];
  completedAt: string | null;
  cancelledAt: string | null;
  visibility: RecordVisibility;
  version: number;
  createdAt: string;
  updatedAt: string;
  subtasks: {
    id: string;
    code: string;
    name: string;
    status: { id: string; label: string; category: TaskStatusCategory; color: string; active: boolean };
    ownerName: string | null;
    dueDate: string | null;
  }[];
  allowed: {
    update: boolean;
    changeOwner: boolean;
    assign: boolean;
    changeStatus: boolean;
    cancel: boolean;
    manageDependencies: boolean;
    createSubtask: boolean;
    viewActivity: boolean;
    manageVisibility: boolean;
    manageClientNotes: boolean;
  };
}

export function TaskHeaderBadges({ t }: { t: TaskDetailData }) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-xs">{t.code}</span>
      <TaskStatusBadge label={t.status.label} color={t.status.color} category={t.status.category} active={t.status.active} />
      <PriorityBadge priority={t.priority} />
      {t.overdue && <OverdueBadge />}
      {!t.overdue && t.dueSoon && <DueSoonBadge />}
    </span>
  );
}

/** Edit and status actions (shown only when allowed). */
export function TaskActions({ t, statuses }: { t: TaskDetailData; statuses: StatusChoice[] }) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {t.allowed.changeStatus && (
        <TaskStatusControl
          task={{ id: t.id, code: t.code, name: t.name, version: t.version, status: t.status }}
          statuses={statuses}
          canChange={t.allowed.changeStatus}
          canCancel={t.allowed.cancel}
        />
      )}
      {t.allowed.update && (
        <>
          <Button variant="outline" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <TaskFormDialog
            open={editing}
            onOpenChange={setEditing}
            projectId={t.project.id}
            task={{
              id: t.id,
              version: t.version,
              name: t.name,
              description: t.description,
              clientNotes: t.clientNotes,
              parentTaskId: t.parent?.id ?? null,
              milestoneId: t.milestone?.id ?? null,
              ownerUserId: t.owner.userId,
              priority: t.priority,
              startDate: t.startDate,
              dueDate: t.dueDate,
              visibility: t.visibility,
            }}
          />
        </>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  );
}

export function TaskOverview({ t, canViewClients }: { t: TaskDetailData; canViewClients: boolean }) {
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>Description</CardTitle>
          </CardHeader>
          <CardContent>
            {t.description ? (
              <MarkdownView source={t.description} />
            ) : (
              <p className="text-sm text-muted-foreground">No description.</p>
            )}
          </CardContent>
        </Card>
        <NotesCard
          id="task-client-notes"
          title="Client Notes"
          help={CLIENT_NOTES_HELP}
          save={(clientNotes) => setTaskClientNotesAction({ taskId: t.id, expectedVersion: t.version, clientNotes })}
          value={t.clientNotes}
          max={CLIENT_NOTES_MAX}
          canEdit={t.allowed.manageClientNotes}
        />
      </div>
      <Card>
        <CardContent className="pt-6">
          <dl className="grid gap-3">
            <Field label="Project">
              <Link href={`/projects/${t.project.id}`} className="hover:underline">
                {t.project.code} · {t.project.name}
              </Link>
            </Field>
            <Field label="Client">
              {t.client ? (
                canViewClients ? (
                  <Link href={`/clients/${t.client.id}`} className="hover:underline">
                    {t.client.name}
                  </Link>
                ) : (
                  t.client.name
                )
              ) : (
                <HiddenClient />
              )}
            </Field>
            <Field label="Parent task">
              {t.parent ? (
                <Link href={`/tasks/${t.parent.id}`} className="hover:underline">
                  {t.parent.code} · {t.parent.name}
                </Link>
              ) : t.parentHidden ? (
                <span className="text-muted-foreground">A task you cannot see</span>
              ) : (
                "—"
              )}
            </Field>
            <Field label="Milestone">
              {t.milestone ? `${t.milestone.name}${t.milestone.status !== "open" ? ` (${t.milestone.status})` : ""}` : "—"}
            </Field>
            <Field label="Owner">
              {t.owner.name}
              {!t.owner.active && <span className="text-muted-foreground"> (inactive)</span>}
            </Field>
            <Field label="Start date">{formatDate(t.startDate)}</Field>
            <Field label="Due date">
              <span className="flex flex-wrap items-center gap-2">
                {formatDate(t.dueDate)}
                {t.overdue && <OverdueBadge />}
              </span>
            </Field>
            {t.warnings.length > 0 && (
              <Field label="Date warnings">
                <ul className="list-inside list-disc text-muted-foreground">
                  {t.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Field>
            )}
            <Field label="Client visibility">
              <span className="flex flex-wrap items-center gap-2">
                {VISIBILITY_LABELS[t.visibility]}
                {t.allowed.manageVisibility && (
                  <VisibilityToggle
                    name={t.name}
                    visibility={t.visibility}
                    onChange={(visibility) =>
                      setTaskVisibilityAction({ taskId: t.id, expectedVersion: t.version, visibility })
                    }
                  />
                )}
              </span>
            </Field>
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}

export function SubtaskList({ t }: { t: TaskDetailData }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-3">
      {t.subtasks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No subtasks.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {t.subtasks.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <Link href={`/tasks/${s.id}`} className="min-w-0 hover:underline">
                <span className="font-mono text-xs text-muted-foreground">{s.code}</span> {s.name}
              </Link>
              <span className="flex items-center gap-2">
                {s.dueDate && <span className="text-xs text-muted-foreground">Due {formatDate(s.dueDate)}</span>}
                <TaskStatusBadge label={s.status.label} color={s.status.color} category={s.status.category} active={s.status.active} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {t.allowed.createSubtask && (
        <>
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            Add subtask
          </Button>
          <TaskFormDialog
            open={adding}
            onOpenChange={setAdding}
            projectId={t.project.id}
            task={null}
            defaults={{ parentTaskId: t.id, ...(t.milestone?.status === "open" ? { milestoneId: t.milestone.id } : {}) }}
          />
        </>
      )}
    </div>
  );
}
