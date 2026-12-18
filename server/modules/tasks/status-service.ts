// Configurable task statuses (tasks.manage_statuses), with the same rules as
// project statuses (D5). Labels, colours and order may change; the category
// never does (database guard), so changing configuration never changes what
// a task or its status history means.
//
// Rules (service and database, migration 0009):
// - exactly one default status, active and in the open category;
// - the default status cannot be deactivated;
// - every category keeps at least one active status;
// - inactive statuses stay on tasks that use them but cannot be newly
//   chosen (task_guard locks the status FOR SHARE, so a concurrent
//   deactivation waits or is seen);
// - statuses are never deleted.
// Every change takes the same transaction advisory lock as the database's
// deferred status-set check ('chronexa:task-statuses'), so task status
// administration is serialised.
import "server-only";
import { asc, count, eq, max, sql } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { STATUS_CATEGORY_LABELS } from "../projects/constants";
import { rethrowTaskError } from "./repository";
import { type TaskStatusCategory, task, taskStatus } from "./schema";
import {
  createTaskStatusSchema,
  reorderTaskStatusesSchema,
  taskStatusRefSchema,
  updateTaskStatusSchema,
} from "./validation";

const KEY = "tasks.manage_statuses";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface TaskStatusOption {
  id: string;
  label: string;
  category: TaskStatusCategory;
  color: string;
  active: boolean;
  isDefault: boolean;
}

export interface TaskStatusAdminRow extends TaskStatusOption {
  version: number;
  taskCount: number;
}

/** Every task status in display order (no authorization: callers check). */
async function taskStatusOptions(): Promise<TaskStatusOption[]> {
  const rows = await db
    .select({
      id: taskStatus.id,
      label: taskStatus.label,
      category: taskStatus.category,
      color: taskStatus.color,
      isActive: taskStatus.isActive,
      isDefault: taskStatus.isDefault,
    })
    .from(taskStatus)
    .orderBy(asc(taskStatus.sortOrder), asc(taskStatus.label));
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    category: r.category,
    color: r.color,
    active: r.isActive,
    isDefault: r.isDefault,
  }));
}

/**
 * Statuses with usage counts, for the administration page. The count covers
 * every task (statuses are global configuration; administrators of statuses
 * see how widely a status is used, never which tasks use it).
 */
export async function listTaskStatusesForAdmin(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<TaskStatusAdminRow[]> {
  authorize(actor, KEY, registry);
  const rows = await db
    .select({
      id: taskStatus.id,
      label: taskStatus.label,
      category: taskStatus.category,
      color: taskStatus.color,
      isActive: taskStatus.isActive,
      isDefault: taskStatus.isDefault,
      version: taskStatus.version,
    })
    .from(taskStatus)
    .orderBy(asc(taskStatus.sortOrder), asc(taskStatus.label));
  // Every task referencing the status, whatever its category and whether
  // the status is still active. A separate grouped query: a correlated
  // subquery in the select list of a single-table query loses its table
  // qualifiers in Drizzle ("status_id" = "id" inside the subquery), which
  // would count nothing.
  const counts = new Map(
    (
      await db
        .select({ statusId: task.statusId, n: count() })
        .from(task)
        .groupBy(task.statusId)
    ).map((c) => [c.statusId, Number(c.n)]),
  );
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    category: r.category,
    color: r.color,
    active: r.isActive,
    isDefault: r.isDefault,
    version: r.version,
    taskCount: counts.get(r.id) ?? 0,
  }));
}

/** Every status (any tasks.view holder: filters, badges, status pickers). */
export async function listTaskStatuses(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<TaskStatusOption[]> {
  authorize(actor, "tasks.view", registry);
  return taskStatusOptions();
}

async function begin(tx: Tx, actor: Actor, registry: Registry) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, KEY, registry);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('chronexa:task-statuses', 0))`,
  );
  return me;
}

async function lockStatus(tx: Tx, statusId: string, expectedVersion?: number) {
  const [row] = await tx
    .select()
    .from(taskStatus)
    .where(eq(taskStatus.id, statusId))
    .for("update");
  if (!row) throw notFound("Status not found.");
  if (expectedVersion !== undefined && row.version !== expectedVersion) {
    throw conflict(
      "This status was changed by someone else. Reload and try again.",
    );
  }
  return row;
}

async function activeInCategory(
  tx: Tx,
  category: TaskStatusCategory,
): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(taskStatus)
    .where(
      sql`${taskStatus.category} = ${category} and ${taskStatus.isActive}`,
    );
  return Number(r.n);
}

export async function createTaskStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ statusId: string }> {
  authorize(actor, KEY, registry);
  const data = parseInput(createTaskStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const [{ top }] = await tx
        .select({ top: max(taskStatus.sortOrder) })
        .from(taskStatus);
      const sortOrder = Math.min((top ?? 0) + 10, 100_000);
      const [row] = await tx
        .insert(taskStatus)
        .values({
          label: data.label,
          category: data.category as TaskStatusCategory,
          color: data.color,
          sortOrder,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: taskStatus.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task_status.created",
        entityType: "task_status",
        entityId: row.id,
        after: {
          label: data.label,
          category: data.category,
          color: data.color,
          sortOrder,
        },
        context: auditContext(me),
      });
      return { statusId: row.id };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export async function updateTaskStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(updateTaskStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const s = await lockStatus(tx, data.statusId, data.expectedVersion);
      const set: Record<string, unknown> = {};
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      if (data.label !== undefined && data.label !== s.label) {
        set.label = data.label;
        before.label = s.label;
        after.label = data.label;
      }
      if (data.color !== undefined && data.color !== s.color) {
        set.color = data.color;
        before.color = s.color;
        after.color = data.color;
      }
      if (Object.keys(set).length === 0)
        return { changed: false, version: s.version };
      const version = s.version + 1;
      await tx
        .update(taskStatus)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(taskStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task_status.updated",
        entityType: "task_status",
        entityId: s.id,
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

async function setActive(
  actor: Actor,
  input: unknown,
  active: boolean,
  registry: Registry,
): Promise<{ version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(taskStatusRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const s = await lockStatus(tx, data.statusId, data.expectedVersion);
      if (s.isActive === active) {
        throw conflict(
          active
            ? "This status is already active."
            : "This status is already inactive.",
        );
      }
      if (!active) {
        if (s.isDefault) {
          throw conflict(
            "The default status cannot be deactivated. Choose another default first.",
          );
        }
        if ((await activeInCategory(tx, s.category)) <= 1) {
          throw conflict(
            `${STATUS_CATEGORY_LABELS[s.category]} needs at least one active status.`,
          );
        }
      }
      const version = s.version + 1;
      await tx
        .update(taskStatus)
        .set({
          isActive: active,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(taskStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: active ? "task_status.activated" : "task_status.deactivated",
        entityType: "task_status",
        entityId: s.id,
        before: { label: s.label, active: s.isActive },
        after: { label: s.label, active },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

export const activateTaskStatus = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => setActive(actor, input, true, registry);
export const deactivateTaskStatus = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => setActive(actor, input, false, registry);

export async function setDefaultTaskStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(taskStatusRefSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const s = await lockStatus(tx, data.statusId, data.expectedVersion);
      if (s.isDefault) throw conflict("This status is already the default.");
      if (!s.isActive || s.category !== "open") {
        throw conflict("The default status must be an active open status.");
      }
      const [old] = await tx
        .select({
          id: taskStatus.id,
          label: taskStatus.label,
          version: taskStatus.version,
        })
        .from(taskStatus)
        .where(eq(taskStatus.isDefault, true))
        .for("update");
      const now = new Date();
      if (old) {
        await tx
          .update(taskStatus)
          .set({
            isDefault: false,
            version: old.version + 1,
            updatedBy: me.userId,
            updatedAt: now,
          })
          .where(eq(taskStatus.id, old.id));
      }
      const version = s.version + 1;
      await tx
        .update(taskStatus)
        .set({ isDefault: true, version, updatedBy: me.userId, updatedAt: now })
        .where(eq(taskStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task_status.default_changed",
        entityType: "task_status",
        entityId: s.id,
        before: {
          defaultStatusId: old?.id ?? null,
          defaultLabel: old?.label ?? null,
        },
        after: { defaultStatusId: s.id, defaultLabel: s.label },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}

/** Sets the display order; orderedIds must list every status exactly once. */
export async function reorderTaskStatuses(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(reorderTaskStatusesSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const rows = await tx
        .select({
          id: taskStatus.id,
          label: taskStatus.label,
          sortOrder: taskStatus.sortOrder,
          version: taskStatus.version,
        })
        .from(taskStatus)
        .orderBy(asc(taskStatus.sortOrder), asc(taskStatus.label))
        .for("update");
      const ids = new Set(rows.map((r) => r.id));
      if (
        data.orderedIds.length !== rows.length ||
        new Set(data.orderedIds).size !== rows.length ||
        !data.orderedIds.every((id) => ids.has(id))
      ) {
        throw conflict("The list of statuses changed. Reload and try again.");
      }
      const byId = new Map(rows.map((r) => [r.id, r]));
      let changed = false;
      const now = new Date();
      for (const [i, id] of data.orderedIds.entries()) {
        const r = byId.get(id)!;
        const sortOrder = (i + 1) * 10;
        if (r.sortOrder === sortOrder) continue;
        changed = true;
        await tx
          .update(taskStatus)
          .set({
            sortOrder,
            version: r.version + 1,
            updatedBy: me.userId,
            updatedAt: now,
          })
          .where(eq(taskStatus.id, id));
      }
      if (!changed) return { changed: false };
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "task_status.reordered",
        entityType: "task_status",
        entityId: null,
        before: { order: rows.map((r) => r.label) },
        after: { order: data.orderedIds.map((id) => byId.get(id)!.label) },
        context: auditContext(me),
      });
      return { changed: true };
    });
  } catch (e) {
    rethrowTaskError(e);
  }
}
