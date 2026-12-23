// Project milestones (D9): name, Markdown description, due date, status
// (open / completed / cancelled), visibility and order. Milestones have no
// code and are never deleted. Every write needs tasks.manage_milestones (and
// tasks.view); reads need tasks.view inside a project visible through
// projects.view (C2). Out-of-scope and missing milestones are NOT_FOUND.
//
// Making a milestone client-visible or hiding it also needs
// tasks.manage_milestone_visibility (visibility-service.ts changes only that).
//
// Completion and cancellation are manual. When open tasks (open or on-hold)
// are still linked, they need the user's confirmation of that number (the
// request carries it; a different number means something changed meanwhile:
// nothing is changed and the new number is returned). The tasks stay linked.
// A closed milestone must be reopened before it can be closed differently.
//
// Milestones of an archived client or project, or of a completed or
// cancelled project, are read-only (service and database). The project's
// cancellation cascade (C5) is part of the project lifecycle (T8).
//
// Lock order (repository.ts): actor → client FOR SHARE → project FOR SHARE
// → milestone FOR UPDATE. Description text is never written to the audit
// log, only that it changed.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  max,
} from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { companyToday } from "@/lib/company-time";
import { writeAudit } from "@/server/core/audit/write";
import type { Actor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { client } from "../clients/schema";
import type { RecordVisibility } from "../projects/schema";
import { OPEN_TASK_CATEGORIES } from "./constants";
import { type Progress, progressOf } from "./progress";
import {
  ARCHIVED_CLIENT_MESSAGE,
  ARCHIVED_PROJECT_MESSAGE,
  CLOSED_PROJECT_MESSAGE,
  type MilestoneRecord,
  type ProjectState,
  findMilestoneInScope,
  findVisibleProject,
  leafCounts,
  lockMilestoneForChange,
  lockProjectForTaskChange,
  milestoneColumns,
  rethrowTaskError,
} from "./repository";
import { type MilestoneStatus, milestone, task } from "./schema";
import {
  MILESTONE_FIELDS,
  changeMilestoneStatusSchema,
  createMilestoneSchema,
  milestoneIdSchema,
  presentKeys,
  projectIdSchema,
  reorderMilestonesSchema,
  updateMilestoneSchema,
} from "./validation";

const MANAGE = "tasks.manage_milestones";
const MANAGE_VISIBILITY = "tasks.manage_milestone_visibility";

export interface MilestoneView {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  dueDate: string | null;
  status: MilestoneStatus;
  completedAt: Date | null;
  cancelledAt: Date | null;
  visibility: RecordVisibility;
  sortOrder: number;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** Open milestone, due date before today (company timezone), project open. */
  overdue: boolean;
  /** Leaf tasks linked to the milestone, within the viewer's task scope (C4). */
  progress: Progress;
  /**
   * Open or on-hold tasks linked to the milestone (all of them, for the
   * completion confirmation). Present only for milestone managers.
   */
  openTasks?: number;
}

export interface ProjectMilestones {
  projectId: string;
  today: string;
  rows: MilestoneView[];
  /** Why milestones cannot be changed right now, or null. */
  readOnlyReason: string | null;
  allowed: {
    manage: boolean;
    /** Also in a completed or cancelled project (not an archived one). */
    manageVisibility: boolean;
  };
}

function readOnlyReason(
  p: ProjectState,
  clientArchived: boolean,
): string | null {
  if (clientArchived) return ARCHIVED_CLIENT_MESSAGE;
  if (p.archivedAt) return ARCHIVED_PROJECT_MESSAGE;
  if (p.statusCategory === "completed" || p.statusCategory === "cancelled")
    return CLOSED_PROJECT_MESSAGE;
  return null;
}

function isOverdue(
  m: { dueDate: string | null; status: MilestoneStatus },
  projectOpen: boolean,
  today: string,
): boolean {
  return (
    projectOpen &&
    m.status === "open" &&
    m.dueDate !== null &&
    m.dueDate < today
  );
}

async function clientArchivedOf(clientId: string): Promise<boolean> {
  const [c] = await db
    .select({ archivedAt: client.archivedAt })
    .from(client)
    .where(eq(client.id, clientId));
  return !!c?.archivedAt;
}

/** Open (or on-hold) tasks linked to each milestone, all of them. */
async function openTaskCounts(
  tx: DbExecutor,
  where: SQL,
): Promise<Map<string, number>> {
  const rows = await tx
    .select({ milestoneId: task.milestoneId, n: count() })
    .from(task)
    .where(
      and(
        where,
        isNotNull(task.milestoneId),
        inArray(task.statusCategory, [...OPEN_TASK_CATEGORIES]),
      ),
    )
    .groupBy(task.milestoneId);
  return new Map(
    rows
      .filter((r) => r.milestoneId !== null)
      .map((r) => [r.milestoneId as string, Number(r.n)]),
  );
}

function toView(
  m: MilestoneRecord,
  progress: Progress,
  projectOpen: boolean,
  today: string,
  openTasks: number | undefined,
): MilestoneView {
  return {
    id: m.id,
    projectId: m.projectId,
    name: m.name,
    description: m.description,
    dueDate: m.dueDate,
    status: m.status,
    completedAt: m.completedAt,
    cancelledAt: m.cancelledAt,
    visibility: m.visibility,
    sortOrder: m.sortOrder,
    version: m.version,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    overdue: isOverdue(m, projectOpen, today),
    progress,
    ...(openTasks !== undefined ? { openTasks } : {}),
  };
}

/**
 * The milestones of one project (tasks.view, project visible), in order,
 * with progress from the leaf tasks the viewer can see.
 */
export async function listProjectMilestones(
  actor: Actor,
  projectId: string,
  registry: Registry = appRegistry,
): Promise<ProjectMilestones> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(projectIdSchema, projectId);
  const p = await findVisibleProject(db, actor, id, registry);
  if (!p) throw notFound("Project not found.");
  const today = companyToday();
  const clientArchived = await clientArchivedOf(p.clientId);
  const reason = readOnlyReason(p, clientArchived);
  const manage = can(actor, MANAGE, registry);
  const projectOpen = reason === null;

  const [rows, counts, open] = await Promise.all([
    db
      .select(milestoneColumns)
      .from(milestone)
      .where(eq(milestone.projectId, id))
      .orderBy(asc(milestone.sortOrder), asc(milestone.createdAt)),
    leafCounts(
      db,
      task.milestoneId,
      and(eq(task.projectId, id), scopeWhere(actor, viewGrant, registry)),
    ),
    manage ? openTaskCounts(db, eq(task.projectId, id)) : Promise.resolve(null),
  ]);

  return {
    projectId: id,
    today,
    rows: rows.map((m) =>
      toView(
        m,
        progressOf(
          counts.get(m.id) ?? { leaves: 0, completed: 0, cancelled: 0 },
        ),
        projectOpen,
        today,
        open ? (open.get(m.id) ?? 0) : undefined,
      ),
    ),
    readOnlyReason: reason,
    allowed: {
      manage: manage && reason === null,
      manageVisibility:
        !clientArchived &&
        !p.archivedAt &&
        can(actor, MANAGE_VISIBILITY, registry),
    },
  };
}

/** One milestone the viewer can see (tasks.view inside a visible project). */
export async function getMilestone(
  actor: Actor,
  milestoneId: string,
  registry: Registry = appRegistry,
): Promise<MilestoneView> {
  const viewGrant = authorize(actor, "tasks.view", registry);
  const id = parseInput(milestoneIdSchema, milestoneId);
  const m = await findMilestoneInScope(db, actor, id, registry);
  if (!m) throw notFound("Milestone not found.");
  const p = await findVisibleProject(db, actor, m.projectId, registry);
  if (!p) throw notFound("Milestone not found.");
  const today = companyToday();
  const reason = readOnlyReason(p, await clientArchivedOf(p.clientId));
  const counts = await leafCounts(
    db,
    task.milestoneId,
    and(eq(task.milestoneId, m.id), scopeWhere(actor, viewGrant, registry)),
  );
  const open = can(actor, MANAGE, registry)
    ? ((await openTaskCounts(db, eq(task.milestoneId, m.id))).get(m.id) ?? 0)
    : undefined;
  return toView(
    m,
    progressOf(counts.get(m.id) ?? { leaves: 0, completed: 0, cancelled: 0 }),
    reason === null,
    today,
    open,
  );
}

export async function createMilestone(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ milestoneId: string; version: number }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(createMilestoneSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, project: p } = await lockProjectForTaskChange(
        tx,
        actor,
        [MANAGE],
        data.projectId,
        registry,
      );
      if (data.visibility !== "internal")
        authorize(me, MANAGE_VISIBILITY, registry);
      const [{ top }] = await tx
        .select({ top: max(milestone.sortOrder) })
        .from(milestone)
        .where(eq(milestone.projectId, p.id));
      const sortOrder = Math.min((top ?? 0) + 10, 100_000);
      const [row] = await tx
        .insert(milestone)
        .values({
          projectId: p.id,
          name: data.name,
          description: data.description,
          dueDate: data.dueDate,
          visibility: data.visibility,
          sortOrder,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: milestone.id, version: milestone.version });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "milestone.created",
        entityType: "milestone",
        entityId: row.id,
        after: {
          projectId: p.id,
          name: data.name,
          dueDate: data.dueDate,
          visibility: data.visibility,
          sortOrder,
          ...(data.description ? { descriptionChanged: true } : {}),
        },
        context: auditContext(me),
      });
      return { milestoneId: row.id, version: row.version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function updateMilestone(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(updateMilestoneSchema, input);
  const keys = presentKeys(input, MILESTONE_FIELDS);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockMilestoneForChange(
        tx,
        actor,
        [MANAGE],
        data.milestoneId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      const values = data as unknown as Record<string, unknown>;
      const set: Record<string, unknown> = {};
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const k of keys) {
        const next = values[k] ?? null;
        // Name and visibility are required: absent or empty means unchanged.
        if ((k === "name" || k === "visibility") && next === null) continue;
        const current = (target as Record<string, unknown>)[k];
        if (next === current) continue;
        set[k] = next;
        if (k === "description") {
          after.descriptionChanged = true;
        } else {
          before[k] = current;
          after[k] = next;
        }
      }
      if (Object.keys(set).length === 0) {
        return { changed: false, version: target.version };
      }
      // Forms may send the current value; only a change needs the permission.
      if (Object.hasOwn(set, "visibility"))
        authorize(me, MANAGE_VISIBILITY, registry);
      const version = target.version + 1;
      await tx
        .update(milestone)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(milestone.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action:
          Object.hasOwn(set, "visibility") && Object.keys(set).length === 1
            ? "milestone.visibility_changed"
            : "milestone.updated",
        entityType: "milestone",
        entityId: target.id,
        before,
        after,
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export const MILESTONE_CONFIRM_MESSAGE =
  "Open tasks are still linked to this milestone. Confirm to continue; the tasks stay linked.";

/**
 * Completes, cancels or reopens a milestone. Completing or cancelling with
 * open tasks linked needs confirmedOpenTasks equal to their current number;
 * otherwise CONFLICT with details { openTasks, needsConfirmation: true }
 * and nothing changes.
 */
export async function changeMilestoneStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number; status: MilestoneStatus; openTasks: number }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(changeMilestoneStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, target } = await lockMilestoneForChange(
        tx,
        actor,
        [MANAGE],
        data.milestoneId,
        registry,
        { expectedVersion: data.expectedVersion },
      );
      const from = target.status;
      const to = data.status;
      if (from === to) {
        throw conflict(
          to === "open"
            ? "This milestone is already open."
            : `This milestone is already ${to}.`,
        );
      }
      if (from !== "open" && to !== "open") {
        throw conflict(
          "Reopen the milestone before moving it to another closed status.",
        );
      }
      // Tasks linking to this milestone lock it FOR SHARE (task_guard), so
      // no new link appears while the milestone row is locked here.
      const openTasks =
        (await openTaskCounts(tx, eq(task.milestoneId, target.id))).get(
          target.id,
        ) ?? 0;
      if (
        to !== "open" &&
        openTasks > 0 &&
        data.confirmedOpenTasks !== openTasks
      ) {
        throw conflict(MILESTONE_CONFIRM_MESSAGE, {
          openTasks,
          needsConfirmation: true,
        });
      }
      const now = new Date();
      const set =
        to === "completed"
          ? { completedAt: now, completedBy: me.userId }
          : to === "cancelled"
            ? { cancelledAt: now, cancelledBy: me.userId }
            : {
                completedAt: null,
                completedBy: null,
                cancelledAt: null,
                cancelledBy: null,
              };
      const version = target.version + 1;
      await tx
        .update(milestone)
        .set({
          ...set,
          status: to,
          version,
          updatedBy: me.userId,
          updatedAt: now,
        })
        .where(eq(milestone.id, target.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action:
          to === "completed"
            ? "milestone.completed"
            : to === "cancelled"
              ? "milestone.cancelled"
              : "milestone.reopened",
        entityType: "milestone",
        entityId: target.id,
        before: { status: from },
        after: { status: to, ...(to !== "open" ? { openTasks } : {}) },
        context: auditContext(me),
      });
      return { version, status: to, openTasks };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

/** Sets the order of a project's milestones; orderedIds lists every one once. */
export async function reorderMilestones(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean }> {
  authorize(actor, MANAGE, registry);
  const data = parseInput(reorderMilestonesSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const { me, project: p } = await lockProjectForTaskChange(
        tx,
        actor,
        [MANAGE],
        data.projectId,
        registry,
      );
      const rows = await tx
        .select({
          id: milestone.id,
          sortOrder: milestone.sortOrder,
          version: milestone.version,
        })
        .from(milestone)
        .where(eq(milestone.projectId, p.id))
        .orderBy(asc(milestone.id))
        .for("update");
      const ids = new Set(rows.map((r) => r.id));
      if (
        data.orderedIds.length !== rows.length ||
        new Set(data.orderedIds).size !== rows.length ||
        !data.orderedIds.every((id) => ids.has(id))
      ) {
        throw conflict("The list of milestones changed. Reload and try again.");
      }
      const byId = new Map(rows.map((r) => [r.id, r]));
      const now = new Date();
      let changed = false;
      for (const [i, id] of data.orderedIds.entries()) {
        const r = byId.get(id)!;
        const sortOrder = (i + 1) * 10;
        if (r.sortOrder === sortOrder) continue;
        changed = true;
        await tx
          .update(milestone)
          .set({
            sortOrder,
            version: r.version + 1,
            updatedBy: me.userId,
            updatedAt: now,
          })
          .where(eq(milestone.id, id));
        await writeAudit(tx, {
          actorUserId: me.userId,
          actorType: "employee",
          action: "milestone.reordered",
          entityType: "milestone",
          entityId: id,
          before: { sortOrder: r.sortOrder },
          after: { sortOrder },
          context: auditContext(me),
        });
      }
      return { changed };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}
