"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress as ProgressBar } from "@/components/ui/progress";
import { formatUtc } from "@/features/access/lib/labels";
import type { ComboOption } from "@/features/clients/components/option-combobox";
import { setProjectVisibilityAction } from "@/server/modules/projects/actions";
import { STATUS_CATEGORY_LABELS, VISIBILITY_LABELS } from "@/server/modules/projects/constants";
import type {
  ProjectPricingModel,
  ProjectPriority,
  ProjectStatusCategory,
  RecordVisibility,
} from "@/server/modules/projects/schema";
import { type Progress, progressLabel } from "@/server/modules/tasks/progress";
import { formatDate } from "../lib/format";
import { MarkdownView } from "./markdown";
import {
  ArchivedBadge,
  HiddenClient,
  OverdueBadge,
  PriorityBadge,
  ProjectStatusBadge,
} from "./project-badges";
import { ProjectForm, type ProjectFormOptions } from "./project-form";
import { VisibilityToggle } from "./visibility-toggle";

/** Plain data from the server page. Protected values are absent when hidden. */
export interface ProjectDetailData {
  id: string;
  code: string;
  name: string;
  client: { id: string; code: string; name: string; status: "active" | "inactive"; archived: boolean } | null;
  owner: { userId: string; name: string; active: boolean };
  /** Owner inactive (older project); shown to viewers with projects.view at All. */
  ownerWarning: boolean;
  status: { id: string; label: string; category: ProjectStatusCategory; color: string; active: boolean };
  priority: ProjectPriority;
  description: string | null;
  cancellationReason?: string | null;
  marketplace: { id: string; label: string; active: boolean } | null;
  zohoApplications: { id: string; label: string; active: boolean }[];
  plannedStartDate: string | null;
  deadline: string | null;
  overdue: boolean;
  actualCompletionDate: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  clientArchived: boolean;
  clientActive: boolean;
  visibility: RecordVisibility;
  version: number;
  createdAt: string;
  updatedAt: string;
  fields: { notesRead: boolean; notesEdit: boolean; pricingRead: boolean; pricingEdit: boolean };
  today: string;
  allowed: {
    update: boolean;
    changeOwner: boolean;
    manageAssignments: boolean;
    changeStatus: boolean;
    cancel: boolean;
    reopen: boolean;
    archive: boolean;
    restore: boolean;
    manageLinks: boolean;
    duplicate: boolean;
    editPricing: boolean;
    viewActivity: boolean;
    manageVisibility: boolean;
  };
}

export interface AssignmentData {
  id: string;
  userId: string;
  name: string;
  employeeActive: boolean;
  assignedAt: string;
  assignedByName: string | null;
  removedAt: string | null;
  removedByName: string | null;
}

export interface LinkData {
  id: string;
  title: string;
  url: string;
  visibility: RecordVisibility;
  version: number;
  createdAt: string;
}

export interface PricingData {
  pricingModel: ProjectPricingModel;
  currencyCode: string;
  agreedAmount: string | null;
  hourlyRate: string | null;
  version: number;
}

export function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-4 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2 break-words">
        {value === null || value === undefined || value === "" ? <span className="text-muted-foreground">—</span> : value}
      </dd>
    </div>
  );
}

export function ProjectHeaderBadges({ p }: { p: ProjectDetailData }) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-sm">{p.code}</span>
      <ProjectStatusBadge label={p.status.label} color={p.status.color} category={p.status.category} active={p.status.active} />
      <PriorityBadge priority={p.priority} />
      {p.overdue && <OverdueBadge />}
      {p.archived && <ArchivedBadge />}
    </span>
  );
}

/** Explains why the project cannot be changed, when it cannot. */
/** Administrator warning for older projects whose owner is inactive (C3). */
export function InactiveOwnerNotice({ p }: { p: ProjectDetailData }) {
  if (!p.ownerWarning) return null;
  return (
    <p role="alert" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
      This project&apos;s owner is inactive. Choose an active owner.
      {p.allowed.changeOwner
        ? " Edit the project to set one; until then no task can be created or reopened here."
        : " Until then no task can be created or reopened here."}
    </p>
  );
}

export function ReadOnlyNotice({ p }: { p: ProjectDetailData }) {
  if (p.clientArchived) {
    return (
      <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
        This project’s client is archived, so the project is read-only. Restore the client to change it.
      </p>
    );
  }
  if (p.archived) {
    return (
      <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
        This project is archived and read-only{p.archivedAt ? ` (since ${formatUtc(p.archivedAt)})` : ""}.
        {p.allowed.restore ? " Restore it to make changes." : ""}
      </p>
    );
  }
  return null;
}

export function ProjectOverview({
  p,
  options,
}: {
  p: ProjectDetailData;
  /** Form options when the viewer may edit; null otherwise. */
  options: ProjectFormOptions | null;
}) {
  const [editing, setEditing] = useState(false);

  if (editing && options) {
    // Keep the project's current (possibly inactive) values selectable.
    const withCurrent = (list: ComboOption[], current: { id: string; label: string; active: boolean }[]) => [
      ...list,
      ...current
        .filter((c) => !list.some((o) => o.value === c.id))
        .map((c) => ({ value: c.id, label: c.label, active: false })),
    ];
    const formOptions: ProjectFormOptions = {
      ...options,
      marketplaces: withCurrent(options.marketplaces, p.marketplace ? [p.marketplace] : []),
      zohoApplications: withCurrent(options.zohoApplications, p.zohoApplications),
      owners:
        options.owners && p.allowed.changeOwner
          ? withCurrent(options.owners, [{ id: p.owner.userId, label: p.owner.name, active: p.owner.active }])
          : null,
    };
    return (
      <Card>
        <CardHeader>
          <CardTitle>Edit project</CardTitle>
        </CardHeader>
        <CardContent>
          <ProjectForm
            mode="edit"
            projectId={p.id}
            version={p.version}
            options={formOptions}
            canManageVisibility={p.allowed.manageVisibility}
            initial={{
              name: p.name,
              priority: p.priority,
              ownerUserId: p.owner.userId,
              marketplaceId: p.marketplace?.id ?? "",
              plannedStartDate: p.plannedStartDate ?? "",
              deadline: p.deadline ?? "",
              zohoApplicationIds: p.zohoApplications.map((z) => z.id),
              description: p.description ?? "",
              visibility: p.visibility,
            }}
            onDone={() => setEditing(false)}
          />
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Details</CardTitle>
          {p.allowed.update && options && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Row
              label="Client"
              value={
                p.client ? (
                  <Link href={`/clients/${p.client.id}`} className="underline-offset-4 hover:underline">
                    {p.client.name} <span className="font-mono text-xs text-muted-foreground">{p.client.code}</span>
                    {p.client.archived ? " (archived)" : p.client.status === "inactive" ? " (inactive)" : ""}
                  </Link>
                ) : (
                  <HiddenClient />
                )
              }
            />
            <Row label="Owner" value={`${p.owner.name}${p.owner.active ? "" : " (inactive)"}`} />
            <Row
              label="Status"
              value={
                <span>
                  {p.status.label}{" "}
                  <span className="text-muted-foreground">({STATUS_CATEGORY_LABELS[p.status.category]})</span>
                </span>
              }
            />
            <Row
              label="Client visibility"
              value={
                <span className="flex flex-wrap items-center gap-2">
                  {VISIBILITY_LABELS[p.visibility]}
                  {p.allowed.manageVisibility && (
                    <VisibilityToggle
                      name={p.name}
                      visibility={p.visibility}
                      onChange={(visibility) =>
                        setProjectVisibilityAction({ projectId: p.id, expectedVersion: p.version, visibility })
                      }
                    />
                  )}
                </span>
              }
            />
            <Row label="Marketplace" value={p.marketplace && `${p.marketplace.label}${p.marketplace.active ? "" : " (inactive)"}`} />
            <Row
              label="Zoho applications"
              value={
                p.zohoApplications.length
                  ? p.zohoApplications.map((z) => `${z.label}${z.active ? "" : " (inactive)"}`).join(", ")
                  : null
              }
            />
            <Row label="Planned start" value={p.plannedStartDate && formatDate(p.plannedStartDate)} />
            <Row
              label="Deadline"
              value={
                p.deadline && (
                  <span className="flex items-center gap-2">
                    {formatDate(p.deadline)}
                    {p.overdue && <OverdueBadge />}
                  </span>
                )
              }
            />
            {p.status.category === "completed" && <Row label="Completed on" value={formatDate(p.actualCompletionDate)} />}
            {p.status.category === "cancelled" && p.cancelledAt && <Row label="Cancelled" value={formatUtc(p.cancelledAt)} />}
            {p.status.category === "cancelled" && p.cancellationReason !== undefined && (
              <Row
                label="Cancellation reason"
                value={p.cancellationReason && <span className="whitespace-pre-line">{p.cancellationReason}</span>}
              />
            )}
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Record</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Row label="Created" value={formatUtc(p.createdAt)} />
            <Row label="Updated" value={formatUtc(p.updatedAt)} />
            {p.archivedAt && <Row label="Archived" value={formatUtc(p.archivedAt)} />}
          </dl>
        </CardContent>
      </Card>
      <Card className="lg:col-span-3">
        <CardHeader>
          <CardTitle>Description</CardTitle>
        </CardHeader>
        <CardContent>
          {p.description ? <MarkdownView source={p.description} /> : <p className="text-sm text-muted-foreground">No description.</p>}
        </CardContent>
      </Card>
    </div>
  );
}

/** Task and milestone progress of a project (Tasks module, read-only). */
export interface ProjectTaskSummaryData {
  progress: Progress;
  openTasks: number;
  overdueTasks: number;
  milestones: { open: number; completed: number; cancelled: number; overdue: number };
}

/**
 * Task progress on the project overview (T12): leaf tasks only (a parent
 * and its subtasks are never counted twice), cancelled tasks excluded from
 * the total, computed on read. Counts only tasks the viewer can see.
 */
export function ProjectTaskSummary({ s, projectId }: { s: ProjectTaskSummaryData; projectId: string }) {
  const m = s.milestones;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle>Tasks &amp; milestones</CardTitle>
        <Button asChild size="sm" variant="outline">
          <Link href={`/projects/${projectId}?tab=tasks`}>View tasks</Link>
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          {s.progress.state === "progress" && (
            <ProgressBar value={s.progress.percent} aria-label={progressLabel(s.progress)} className="h-2" />
          )}
          <p className="text-sm text-muted-foreground">{progressLabel(s.progress)}</p>
        </div>
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">Open tasks</dt>
            <dd className="font-medium tabular-nums">{s.openTasks}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Overdue tasks</dt>
            <dd className="font-medium tabular-nums">{s.overdueTasks}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Milestones</dt>
            <dd className="font-medium tabular-nums">
              {m.completed} of {m.open + m.completed} done
              {m.cancelled > 0 && <span className="font-normal text-muted-foreground"> · {m.cancelled} cancelled</span>}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Overdue milestones</dt>
            <dd className="font-medium tabular-nums">{m.overdue}</dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}
