// Configurable project statuses (projects.manage_statuses). Labels, colours
// and order may change; the category never does (database guard), so
// changing configuration never changes what a project or its history means.
//
// Rules (service and database):
// - exactly one default status, active and in the open category;
// - the default status cannot be deactivated;
// - every category keeps at least one active status;
// - inactive statuses stay on projects that use them but cannot be newly
//   chosen; a project choosing a status locks it FOR SHARE, so a concurrent
//   deactivation waits (or is seen) instead of slipping past the check.
// Every change takes the same transaction advisory lock as the database's
// deferred status-set check, so status administration is serialised.
import "server-only";
import { asc, count, eq, max, sql } from "drizzle-orm";
import { db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize } from "@/server/core/authz/authorize";
import { conflict, notFound } from "@/server/core/authz/errors";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { STATUS_CATEGORY_LABELS } from "./constants";
import { type StatusOption, statusOptions } from "./project-service";
import { rethrowProjectError } from "./repository";
import { type ProjectStatusCategory, project, projectStatus } from "./schema";
import {
  createStatusSchema,
  reorderStatusesSchema,
  statusRefSchema,
  updateStatusSchema,
} from "./validation";

const KEY = "projects.manage_statuses";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface StatusAdminRow extends StatusOption {
  version: number;
  projectCount: number;
}

/** Statuses with usage counts, for the status administration page. */
export async function listStatusesForAdmin(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<StatusAdminRow[]> {
  authorize(actor, KEY, registry);
  const rows = await db
    .select({
      id: projectStatus.id,
      label: projectStatus.label,
      category: projectStatus.category,
      color: projectStatus.color,
      isActive: projectStatus.isActive,
      isDefault: projectStatus.isDefault,
      version: projectStatus.version,
    })
    .from(projectStatus)
    .orderBy(asc(projectStatus.sortOrder), asc(projectStatus.label));
  // Every project using the status (archived included, active or inactive
  // status). A separate grouped query: a correlated subquery in the select
  // list of a single-table Drizzle query loses its table qualifiers
  // ("status_id" = "id" inside the subquery), which counted nothing.
  const counts = new Map(
    (
      await db
        .select({ statusId: project.statusId, n: count() })
        .from(project)
        .groupBy(project.statusId)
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
    projectCount: counts.get(r.id) ?? 0,
  }));
}

/** Every status (any projects.view holder: list filters, badges). */
export async function listStatuses(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<StatusOption[]> {
  authorize(actor, "projects.view", registry);
  return statusOptions();
}

async function begin(tx: Tx, actor: Actor, registry: Registry) {
  const me = await lockActor(tx, actor, registry);
  authorize(me, KEY, registry);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('chronexa:project-statuses', 0))`,
  );
  return me;
}

async function lockStatus(tx: Tx, statusId: string, expectedVersion?: number) {
  const [row] = await tx
    .select()
    .from(projectStatus)
    .where(eq(projectStatus.id, statusId))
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
  category: ProjectStatusCategory,
): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(projectStatus)
    .where(
      sql`${projectStatus.category} = ${category} and ${projectStatus.isActive}`,
    );
  return Number(r.n);
}

export async function createStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ statusId: string }> {
  authorize(actor, KEY, registry);
  const data = parseInput(createStatusSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const [{ top }] = await tx
        .select({ top: max(projectStatus.sortOrder) })
        .from(projectStatus);
      const sortOrder = Math.min((top ?? 0) + 10, 100_000);
      const [row] = await tx
        .insert(projectStatus)
        .values({
          label: data.label,
          category: data.category as ProjectStatusCategory,
          color: data.color,
          sortOrder,
          createdBy: me.userId,
          updatedBy: me.userId,
        })
        .returning({ id: projectStatus.id });
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project_status.created",
        entityType: "project_status",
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
    rethrowProjectError(e);
  }
}

export async function updateStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean; version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(updateStatusSchema, input);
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
        .update(projectStatus)
        .set({ ...set, version, updatedBy: me.userId, updatedAt: new Date() })
        .where(eq(projectStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project_status.updated",
        entityType: "project_status",
        entityId: s.id,
        before,
        after,
        context: auditContext(me),
      });
      return { changed: true, version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

async function setActive(
  actor: Actor,
  input: unknown,
  active: boolean,
  registry: Registry,
): Promise<{ version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(statusRefSchema, input);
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
        .update(projectStatus)
        .set({
          isActive: active,
          version,
          updatedBy: me.userId,
          updatedAt: new Date(),
        })
        .where(eq(projectStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: active
          ? "project_status.activated"
          : "project_status.deactivated",
        entityType: "project_status",
        entityId: s.id,
        before: { label: s.label, active: s.isActive },
        after: { label: s.label, active },
        context: auditContext(me),
      });
      return { version };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}

export const activateStatus = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => setActive(actor, input, true, registry);
export const deactivateStatus = (
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) => setActive(actor, input, false, registry);

export async function setDefaultStatus(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, KEY, registry);
  const data = parseInput(statusRefSchema, input);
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
          id: projectStatus.id,
          label: projectStatus.label,
          version: projectStatus.version,
        })
        .from(projectStatus)
        .where(eq(projectStatus.isDefault, true))
        .for("update");
      const now = new Date();
      if (old) {
        await tx
          .update(projectStatus)
          .set({
            isDefault: false,
            version: old.version + 1,
            updatedBy: me.userId,
            updatedAt: now,
          })
          .where(eq(projectStatus.id, old.id));
      }
      const version = s.version + 1;
      await tx
        .update(projectStatus)
        .set({ isDefault: true, version, updatedBy: me.userId, updatedAt: now })
        .where(eq(projectStatus.id, s.id));
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project_status.default_changed",
        entityType: "project_status",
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
    rethrowProjectError(e);
  }
}

/** Sets the display order; orderedIds must list every status exactly once. */
export async function reorderStatuses(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean }> {
  authorize(actor, KEY, registry);
  const data = parseInput(reorderStatusesSchema, input);
  try {
    return await db.transaction(async (tx) => {
      const me = await begin(tx, actor, registry);
      const rows = await tx
        .select({
          id: projectStatus.id,
          label: projectStatus.label,
          sortOrder: projectStatus.sortOrder,
          version: projectStatus.version,
        })
        .from(projectStatus)
        .orderBy(asc(projectStatus.sortOrder), asc(projectStatus.label))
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
          .update(projectStatus)
          .set({
            sortOrder,
            version: r.version + 1,
            updatedBy: me.userId,
            updatedAt: now,
          })
          .where(eq(projectStatus.id, id));
      }
      if (!changed) return { changed: false };
      await writeAudit(tx, {
        actorUserId: me.userId,
        actorType: "employee",
        action: "project_status.reordered",
        entityType: "project_status",
        entityId: null,
        before: { order: rows.map((r) => r.label) },
        after: { order: data.orderedIds.map((id) => byId.get(id)!.label) },
        context: auditContext(me),
      });
      return { changed: true };
    });
  } catch (e) {
    rethrowProjectError(e);
  }
}
