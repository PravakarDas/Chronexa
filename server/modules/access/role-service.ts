// Role management. Every function authorizes first, validates against the
// registry, enforces the escalation rules and writes audit entries in the
// same transaction as the change.
import "server-only";
import {
  and,
  asc,
  count,
  eq,
  ilike,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can, grantOf } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
} from "@/server/core/authz/errors";
import {
  grantsBeyondActor,
  grantsInDisabledModules,
} from "@/server/core/authz/escalation";
import { appRegistry, type Registry } from "@/server/core/registry";
import type { Scope } from "@/server/core/registry/types";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import {
  type GrantMap,
  diffGrants,
  grantsToObject,
  isEmptyDiff,
  normaliseGrants,
  registeredOnly,
} from "./grants";
import {
  type RoleRow,
  assertNameAvailable,
  findRole,
  memberCount,
  replaceGrants,
  roleGrants,
  uniqueRoleKey,
} from "./repository";
import { employee, role, rolePermission } from "./schema";
import {
  archiveRoleSchema,
  createRoleSchema,
  duplicateRoleSchema,
  listRolesSchema,
  roleIdSchema,
  setRoleActiveSchema,
  updateRoleSchema,
} from "./validation";

export interface RoleSummary {
  id: string;
  key: string;
  name: string;
  description: string | null;
  isProtected: boolean;
  isSystem: boolean;
  isActive: boolean;
  archivedAt: Date | null;
  version: number;
  /**
   * Employees holding the role. Null unless the viewer may see every
   * employee (employees.view at the All scope).
   */
  memberCount: number | null;
  grantCount: number;
  updatedAt: Date;
}

export interface RoleDetail extends RoleSummary {
  grants: Record<string, Scope | null>;
  /**
   * Stored keys of modules that are not registered. They grant nothing, and
   * saving the role keeps them so they apply again if the module returns.
   */
  obsoleteKeys: string[];
}

function snapshot(r: RoleRow, grants?: ReadonlyMap<string, Scope | null>) {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    isActive: r.isActive,
    archived: r.archivedAt !== null,
    version: r.version,
    ...(grants ? { grants: grantsToObject(grants) } : {}),
  };
}

/** Rules shared by every change to an existing role. */
function assertRoleChangeable(
  actor: Actor,
  r: RoleRow,
  current: GrantMap,
  registry: Registry,
) {
  if (r.isProtected) throw forbidden("The Super Admin role cannot be changed.");
  if (actor.role?.id === r.id)
    throw forbidden("You cannot change the role you hold.");
  const beyond = grantsBeyondActor(
    actor,
    registeredOnly(current, registry),
    registry,
  );
  if (beyond.length) {
    throw forbidden(
      "This role has permissions you do not hold, so you cannot change it.",
      {
        permissions: beyond,
      },
    );
  }
}

function assertVersion(r: RoleRow, expected: number) {
  if (r.version !== expected) {
    throw conflict(
      "This role was changed by someone else. Reload and try again.",
      {
        currentVersion: r.version,
      },
    );
  }
}

function assertGrantable(actor: Actor, grants: GrantMap, registry: Registry) {
  const beyond = grantsBeyondActor(actor, grants, registry);
  if (beyond.length) {
    throw forbidden("You cannot grant permissions or scopes you do not hold.", {
      permissions: beyond,
    });
  }
}

/** New or widened grants must belong to a module that is enabled right now. */
function assertModulesEnabled(
  actor: Actor,
  keys: Iterable<string>,
  registry: Registry,
) {
  const disabled = grantsInDisabledModules(actor, keys, registry);
  if (disabled.length) {
    throw forbidden("Permissions of a disabled module cannot be granted.", {
      permissions: disabled,
    });
  }
}

/**
 * The actor's access as it is inside this transaction, locked until commit.
 * Re-checks the action's own permission, so a revoked permission fails here
 * even if the request started before the revocation.
 */
async function freshActor(
  tx: DbExecutor,
  actor: Actor,
  key: string,
  registry: Registry,
) {
  const fresh = await lockActor(tx, actor, registry);
  authorize(fresh, key, registry);
  return fresh;
}

/** Member counts are only shown to actors who may see every employee. */
export function canSeeMemberCounts(
  actor: Actor,
  registry: Registry = appRegistry,
): boolean {
  return grantOf(actor, "employees.view", registry)?.scope === "all";
}

function membersBlockMessage(
  actor: Actor,
  n: number,
  verb: string,
  registry: Registry,
) {
  return canSeeMemberCounts(actor, registry)
    ? conflict(
        `${n} employee${n === 1 ? " has" : "s have"} this role. Reassign them before ${verb} it.`,
        { memberCount: n },
      )
    : conflict(
        `Employees still have this role. They must be reassigned before ${verb} it.`,
      );
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
}

// ---------------------------------------------------------------- queries

export async function listRoles(
  actor: Actor,
  input: unknown = {},
): Promise<RoleSummary[]> {
  authorize(actor, "roles.view");
  const { status, search } = parseInput(listRolesSchema, input);

  const conditions = [];
  if (status === "active") conditions.push(eq(role.isActive, true));
  if (status === "inactive")
    conditions.push(and(eq(role.isActive, false), isNull(role.archivedAt)));
  if (status === "archived") conditions.push(isNotNull(role.archivedAt));
  if (search) {
    const term = `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conditions.push(or(ilike(role.name, term), ilike(role.description, term)));
  }

  const members = db
    .select({ roleId: employee.roleId, n: count().as("n") })
    .from(employee)
    .groupBy(employee.roleId)
    .as("members");
  const grantsCount = db
    .select({ roleId: rolePermission.roleId, g: count().as("g") })
    .from(rolePermission)
    .groupBy(rolePermission.roleId)
    .as("grants_count");

  const rows = await db
    .select({
      role,
      memberCount: sql<number>`coalesce(${members.n}, 0)::int`,
      grantCount: sql<number>`coalesce(${grantsCount.g}, 0)::int`,
    })
    .from(role)
    .leftJoin(members, eq(members.roleId, role.id))
    .leftJoin(grantsCount, eq(grantsCount.roleId, role.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(
      sql`${role.isProtected} desc`,
      sql`${role.archivedAt} is not null`,
      asc(role.name),
    );

  const showCounts = canSeeMemberCounts(actor);
  return rows.map(({ role: r, memberCount: m, grantCount: g }) => ({
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    isProtected: r.isProtected,
    isSystem: r.isSystem,
    isActive: r.isActive,
    archivedAt: r.archivedAt,
    version: r.version,
    memberCount: showCounts ? m : null,
    grantCount: r.isProtected ? 0 : g,
    updatedAt: r.updatedAt,
  }));
}

export async function getRole(
  actor: Actor,
  roleId: unknown,
  registry: Registry = appRegistry,
): Promise<RoleDetail> {
  authorize(actor, "roles.view");
  const id = parseInput(roleIdSchema, roleId);
  const r = await findRole(db, id);
  if (!r) throw notFound("Role not found.");
  const stored = await roleGrants(db, id);
  const registered = registeredOnly(stored, registry);
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    isProtected: r.isProtected,
    isSystem: r.isSystem,
    isActive: r.isActive,
    archivedAt: r.archivedAt,
    version: r.version,
    memberCount: canSeeMemberCounts(actor, registry)
      ? await memberCount(db, id)
      : null,
    grantCount: registered.size,
    updatedAt: r.updatedAt,
    grants: grantsToObject(registered),
    obsoleteKeys: [...stored.keys()].filter((k) => !registered.has(k)).sort(),
  };
}

// -------------------------------------------------------------- mutations

export async function createRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ id: string; key: string }> {
  authorize(actor, "roles.create", registry);
  const data = parseInput(createRoleSchema, input);
  const grants = normaliseGrants(data.grants, registry);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.create", registry);
      assertGrantable(me, grants, registry);
      assertModulesEnabled(me, grants.keys(), registry);
      await assertNameAvailable(tx, data.name);
      const key = await uniqueRoleKey(tx, data.name);
      const [created] = await tx
        .insert(role)
        .values({
          key,
          name: data.name,
          description: data.description ?? null,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        })
        .returning();
      await replaceGrants(tx, created.id, new Map(), grants, actor.userId);
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "role.created",
        entityType: "role",
        entityId: created.id,
        after: snapshot(created, grants),
        context: auditContext(actor),
      });
      return { id: created.id, key };
    }),
  );
}

export async function duplicateRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ id: string; key: string }> {
  authorize(actor, "roles.create", registry);
  const data = parseInput(duplicateRoleSchema, input);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.create", registry);
      const source = await findRole(tx, data.sourceRoleId, "share");
      if (!source) throw notFound("Role not found.");
      if (source.isProtected)
        throw forbidden("The Super Admin role cannot be duplicated.");
      // Only registered grants are copied: the new role starts clean.
      const grants = registeredOnly(await roleGrants(tx, source.id), registry);
      assertGrantable(me, grants, registry);
      assertModulesEnabled(me, grants.keys(), registry);

      await assertNameAvailable(tx, data.name);
      const key = await uniqueRoleKey(tx, data.name);
      const [created] = await tx
        .insert(role)
        .values({
          key,
          name: data.name,
          description: data.description ?? source.description,
          createdBy: actor.userId,
          updatedBy: actor.userId,
        })
        .returning();
      await replaceGrants(tx, created.id, new Map(), grants, actor.userId);
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "role.duplicated",
        entityType: "role",
        entityId: created.id,
        after: {
          ...snapshot(created, grants),
          sourceRoleId: source.id,
          sourceRoleName: source.name,
        },
        context: auditContext(actor),
      });
      return { id: created.id, key };
    }),
  );
}

export async function updateRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "roles.edit", registry);
  const data = parseInput(updateRoleSchema, input);
  const next = normaliseGrants(data.grants, registry);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.edit", registry);
      const r = await findRole(tx, data.roleId, "update");
      if (!r) throw notFound("Role not found.");
      if (r.archivedAt)
        throw conflict("Archived roles cannot be edited. Restore it first.");
      const stored = await roleGrants(tx, r.id);
      const current = registeredOnly(stored, registry);
      assertRoleChangeable(me, r, stored, registry);
      assertVersion(r, data.expectedVersion);
      assertGrantable(me, next, registry);

      const description = data.description ?? null;
      const detailsChanged =
        r.name !== data.name || r.description !== description;
      // Only registered keys can be edited; grants of unregistered modules are
      // kept as they are (see RoleDetail.obsoleteKeys).
      const diff = diffGrants(current, next);
      assertModulesEnabled(
        me,
        [...diff.added.map((g) => g.key), ...diff.changed.map((g) => g.key)],
        registry,
      );
      const toStore = new Map(next);
      for (const [key, scope] of stored)
        if (!current.has(key)) toStore.set(key, scope);
      if (!detailsChanged && isEmptyDiff(diff)) return { version: r.version };

      if (r.name.toLowerCase() !== data.name.toLowerCase()) {
        await assertNameAvailable(tx, data.name, r.id);
      }
      const [updated] = await tx
        .update(role)
        .set({
          name: data.name,
          description,
          version: r.version + 1,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(role.id, r.id))
        .returning();
      await replaceGrants(tx, r.id, stored, toStore, actor.userId);

      const ctx = auditContext(actor);
      if (detailsChanged) {
        await writeAudit(tx, {
          actorUserId: actor.userId,
          actorType: "employee",
          action: "role.updated",
          entityType: "role",
          entityId: r.id,
          before: { name: r.name, description: r.description },
          after: { name: updated.name, description: updated.description },
          context: ctx,
        });
      }
      if (!isEmptyDiff(diff)) {
        await writeAudit(tx, {
          actorUserId: actor.userId,
          actorType: "employee",
          action: "role.permissions_changed",
          entityType: "role",
          entityId: r.id,
          before: { grants: grantsToObject(current) },
          after: { grants: grantsToObject(next), diff: { ...diff } },
          context: ctx,
        });
      }
      return { version: updated.version };
    }),
  );
}

export async function setRoleActive(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "roles.edit", registry);
  const data = parseInput(setRoleActiveSchema, input);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.edit", registry);
      const r = await findRole(tx, data.roleId, "update");
      if (!r) throw notFound("Role not found.");
      if (r.archivedAt)
        throw conflict("Archived roles cannot be activated. Restore it first.");
      assertRoleChangeable(me, r, await roleGrants(tx, r.id), registry);
      assertVersion(r, data.expectedVersion);
      if (r.isActive === data.active) return { version: r.version };

      if (!data.active) {
        const n = await memberCount(tx, r.id);
        if (n > 0) throw membersBlockMessage(me, n, "deactivating", registry);
      }
      const [updated] = await tx
        .update(role)
        .set({
          isActive: data.active,
          version: r.version + 1,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(role.id, r.id))
        .returning();
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: data.active ? "role.activated" : "role.deactivated",
        entityType: "role",
        entityId: r.id,
        before: { isActive: r.isActive },
        after: { isActive: updated.isActive },
        context: auditContext(actor),
      });
      return { version: updated.version };
    }),
  );
}

export async function archiveRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "roles.archive", registry);
  const data = parseInput(archiveRoleSchema, input);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.archive", registry);
      const r = await findRole(tx, data.roleId, "update");
      if (!r) throw notFound("Role not found.");
      assertRoleChangeable(me, r, await roleGrants(tx, r.id), registry);
      assertVersion(r, data.expectedVersion);
      if (r.archivedAt) return { version: r.version };
      const n = await memberCount(tx, r.id);
      if (n > 0) throw membersBlockMessage(me, n, "archiving", registry);
      const [updated] = await tx
        .update(role)
        .set({
          isActive: false,
          archivedAt: new Date(),
          archivedBy: actor.userId,
          version: r.version + 1,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(role.id, r.id))
        .returning();
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "role.archived",
        entityType: "role",
        entityId: r.id,
        before: snapshot(r),
        after: snapshot(updated),
        context: auditContext(actor),
      });
      return { version: updated.version };
    }),
  );
}

export async function restoreRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "roles.archive", registry);
  const data = parseInput(archiveRoleSchema, input);

  return run(() =>
    db.transaction(async (tx) => {
      const me = await freshActor(tx, actor, "roles.archive", registry);
      const r = await findRole(tx, data.roleId, "update");
      if (!r) throw notFound("Role not found.");
      assertRoleChangeable(me, r, await roleGrants(tx, r.id), registry);
      assertVersion(r, data.expectedVersion);
      if (!r.archivedAt) return { version: r.version };
      // Restored roles come back inactive; activating is a separate step.
      const [updated] = await tx
        .update(role)
        .set({
          archivedAt: null,
          archivedBy: null,
          version: r.version + 1,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(role.id, r.id))
        .returning();
      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "role.restored",
        entityType: "role",
        entityId: r.id,
        before: snapshot(r),
        after: snapshot(updated),
        context: auditContext(actor),
      });
      return { version: updated.version };
    }),
  );
}

// ------------------------------------------------------- UI capabilities

export interface RoleCapabilities {
  edit: boolean;
  toggleActive: boolean;
  archive: boolean;
  restore: boolean;
  duplicate: boolean;
  /** Why the role cannot be changed by this actor, if it cannot. */
  lockedReason: string | null;
}

/**
 * What the actor may do with each role, for enabling buttons. A hint only:
 * every mutation re-checks on the server.
 */
export async function roleCapabilities(
  actor: Actor,
  roles: readonly Pick<RoleSummary, "id" | "isProtected" | "archivedAt">[],
  registry: Registry = appRegistry,
): Promise<Record<string, RoleCapabilities>> {
  authorize(actor, "roles.view", registry);
  const rows = roles.length
    ? await db
        .select({
          roleId: rolePermission.roleId,
          key: rolePermission.permissionKey,
          scope: rolePermission.scope,
        })
        .from(rolePermission)
    : [];
  const byRole = new Map<string, Map<string, Scope | null>>();
  for (const r of rows) {
    if (!byRole.has(r.roleId)) byRole.set(r.roleId, new Map());
    byRole.get(r.roleId)!.set(r.key, r.scope);
  }
  const canEdit = can(actor, "roles.edit", registry);
  const canArchive = can(actor, "roles.archive", registry);
  const canCreate = can(actor, "roles.create", registry);

  const out: Record<string, RoleCapabilities> = {};
  for (const r of roles) {
    const grants = registeredOnly(byRole.get(r.id) ?? new Map(), registry);
    const beyond = grantsBeyondActor(actor, grants, registry).length > 0;
    const lockedReason = r.isProtected
      ? "The Super Admin role is protected and cannot be changed."
      : actor.role?.id === r.id
        ? "You cannot change the role you hold."
        : beyond
          ? "This role has permissions you do not hold."
          : null;
    const changeable = lockedReason === null;
    const archived = r.archivedAt !== null;
    out[r.id] = {
      edit: canEdit && changeable && !archived,
      toggleActive: canEdit && changeable && !archived,
      archive: canArchive && changeable && !archived,
      restore: canArchive && changeable && archived,
      duplicate: canCreate && !r.isProtected && !beyond,
      lockedReason,
    };
  }
  return out;
}
