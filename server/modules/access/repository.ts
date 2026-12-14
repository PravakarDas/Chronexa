// Database access for access management. No authorization here: services
// call these after authorize(), inside their transactions.
import "server-only";
import { and, count, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { conflict } from "@/server/core/authz/errors";
import type { Scope } from "@/server/core/registry/types";
import { employee, role, rolePermission } from "./schema";

export type RoleRow = typeof role.$inferSelect;

export async function findRole(
  tx: DbExecutor,
  roleId: string,
  lock?: "update" | "share",
): Promise<RoleRow | undefined> {
  const q = tx.select().from(role).where(eq(role.id, roleId)).limit(1);
  const rows = lock ? await q.for(lock) : await q;
  return rows[0];
}

export async function roleGrants(
  tx: DbExecutor,
  roleId: string,
): Promise<Map<string, Scope | null>> {
  const rows = await tx
    .select({ key: rolePermission.permissionKey, scope: rolePermission.scope })
    .from(rolePermission)
    .where(eq(rolePermission.roleId, roleId));
  return new Map(rows.map((r) => [r.key, r.scope]));
}

export async function memberCount(
  tx: DbExecutor,
  roleId: string,
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(employee)
    .where(eq(employee.roleId, roleId));
  return Number(row?.n ?? 0);
}

export async function findRoleByName(
  tx: DbExecutor,
  name: string,
): Promise<RoleRow | undefined> {
  const [row] = await tx
    .select()
    .from(role)
    .where(sql`lower(${role.name}) = lower(${name})`)
    .limit(1);
  return row;
}

export async function assertNameAvailable(
  tx: DbExecutor,
  name: string,
  exceptRoleId?: string,
): Promise<void> {
  const existing = await findRoleByName(tx, name);
  if (existing && existing.id !== exceptRoleId) {
    throw conflict(
      existing.archivedAt
        ? `An archived role is already named "${existing.name}". Restore it or choose another name.`
        : `A role named "${existing.name}" already exists.`,
      { field: "name" },
    );
  }
}

/** Writes the grant set, changing only rows that differ. */
export async function replaceGrants(
  tx: DbExecutor,
  roleId: string,
  before: ReadonlyMap<string, Scope | null>,
  after: ReadonlyMap<string, Scope | null>,
  actorUserId: string,
): Promise<void> {
  const removed = [...before.keys()].filter((k) => !after.has(k));
  for (const key of removed) {
    await tx
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, roleId),
          eq(rolePermission.permissionKey, key),
        ),
      );
  }
  for (const [key, scope] of after) {
    if (!before.has(key)) {
      await tx.insert(rolePermission).values({
        roleId,
        permissionKey: key,
        scope,
        grantedBy: actorUserId,
      });
    } else if ((before.get(key) ?? null) !== scope) {
      await tx
        .update(rolePermission)
        .set({ scope, grantedBy: actorUserId, grantedAt: new Date() })
        .where(
          and(
            eq(rolePermission.roleId, roleId),
            eq(rolePermission.permissionKey, key),
          ),
        );
    }
  }
}

/** Generates a unique, stable slug for a new role. */
export async function uniqueRoleKey(
  tx: DbExecutor,
  name: string,
): Promise<string> {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "role";
  const start = /^[a-z0-9]/.test(base) ? base : `r_${base}`;
  for (let i = 1; i <= 1000; i += 1) {
    const candidate = i === 1 ? start : `${start}_${i}`;
    const [hit] = await tx
      .select({ id: role.id })
      .from(role)
      .where(eq(role.key, candidate))
      .limit(1);
    if (!hit) return candidate;
  }
  throw conflict("Could not generate a unique role key.");
}

/**
 * Last-administrator safety check: the protected account must remain an
 * active employee holding the active protected role. Serialised with an
 * advisory lock so concurrent changes cannot both pass.
 */
export async function assertAdministratorInvariant(
  tx: DbExecutor,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('chronexa:admin-invariant'))`,
  );
  const [row] = await tx
    .select({ n: count() })
    .from(employee)
    .innerJoin(role, eq(role.id, employee.roleId))
    .where(
      and(
        eq(employee.isProtected, true),
        eq(employee.status, "active"),
        eq(role.isProtected, true),
        eq(role.isActive, true),
        sql`${role.archivedAt} is null`,
      ),
    );
  if (Number(row?.n ?? 0) < 1) {
    throw conflict(
      "This change would leave Chronexa without an active administrator.",
    );
  }
}
