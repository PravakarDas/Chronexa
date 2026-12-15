// Loads the authorization subject for a user from the database. Called once
// per request (see current-actor.ts); nothing is cached between requests, so
// role and permission changes apply on the user's next request.
import "server-only";
import { eq } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { user } from "@/db/schema";
import { appRegistry, type Registry } from "@/server/core/registry";
import { resolveEnabledModules } from "@/server/core/registry/registry";
import { isScope, type Scope } from "@/server/core/registry/types";
import {
  type EmployeeStatus,
  employee,
  moduleSetting,
  role,
  rolePermission,
} from "@/server/modules/access/schema";
import { unauthenticated } from "./errors";

export interface ActorContext {
  via: "session" | "api_key" | "mcp" | "cli" | "test";
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

export interface Actor {
  userId: string;
  name: string;
  email: string;
  employee: { status: EmployeeStatus; isProtected: boolean } | null;
  role: {
    id: string;
    key: string;
    name: string;
    isProtected: boolean;
    isActive: boolean;
    archived: boolean;
  } | null;
  /** Active employee holding an active, non-archived role. */
  hasAccess: boolean;
  /** Protected account holding the protected role. */
  isSuperAdmin: boolean;
  /** Raw grants of the role (registered or not); evaluated by authorize(). */
  grants: ReadonlyMap<string, Scope | null>;
  enabledModules: ReadonlySet<string>;
  context: ActorContext;
}

/**
 * Re-reads the actor inside a write transaction and locks what their access
 * depends on (their employee row, their role row and the module switches)
 * until the transaction ends. Escalation checks then use the actor's access
 * as it is now, and a concurrent change to that access waits instead of
 * slipping in between the check and the commit.
 */
export async function lockActor(
  tx: DbExecutor,
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<Actor> {
  await tx
    .select({ id: employee.userId })
    .from(employee)
    .where(eq(employee.userId, actor.userId))
    .for("share");
  await tx
    .select({ id: role.id })
    .from(role)
    .innerJoin(employee, eq(employee.roleId, role.id))
    .where(eq(employee.userId, actor.userId))
    .for("share", { of: role });
  await tx
    .select({ key: moduleSetting.moduleKey })
    .from(moduleSetting)
    .for("share");
  const fresh = await loadActor(tx, actor.userId, actor.context, registry);
  if (!fresh) throw unauthenticated();
  return fresh;
}

export async function loadActor(
  executor: DbExecutor,
  userId: string,
  context: ActorContext,
  registry: Registry = appRegistry,
): Promise<Actor | null> {
  const [row] = await executor
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      employeeStatus: employee.status,
      employeeProtected: employee.isProtected,
      roleId: role.id,
      roleKey: role.key,
      roleName: role.name,
      roleProtected: role.isProtected,
      roleActive: role.isActive,
      roleArchivedAt: role.archivedAt,
    })
    .from(user)
    .leftJoin(employee, eq(employee.userId, user.id))
    .leftJoin(role, eq(role.id, employee.roleId))
    .where(eq(user.id, userId))
    .limit(1);
  if (!row) return null;

  const emp =
    row.employeeStatus === null
      ? null
      : {
          status: row.employeeStatus,
          isProtected: row.employeeProtected === true,
        };
  const r =
    row.roleId === null
      ? null
      : {
          id: row.roleId,
          key: row.roleKey!,
          name: row.roleName!,
          isProtected: row.roleProtected === true,
          isActive: row.roleActive === true,
          archived: row.roleArchivedAt !== null,
        };

  const hasAccess =
    emp !== null &&
    emp.status === "active" &&
    r !== null &&
    r.isActive &&
    !r.archived;
  const isSuperAdmin = hasAccess && r!.isProtected && emp!.isProtected;

  const grants = new Map<string, Scope | null>();
  if (hasAccess && !isSuperAdmin) {
    const rows = await executor
      .select({
        key: rolePermission.permissionKey,
        scope: rolePermission.scope,
      })
      .from(rolePermission)
      .where(eq(rolePermission.roleId, r!.id));
    for (const g of rows) grants.set(g.key, isScope(g.scope) ? g.scope : null);
  }

  const settings = hasAccess
    ? new Map(
        (
          await executor
            .select({
              key: moduleSetting.moduleKey,
              enabled: moduleSetting.enabled,
            })
            .from(moduleSetting)
        ).map((s) => [s.key, s.enabled]),
      )
    : new Map<string, boolean>();

  return {
    userId: row.userId,
    name: row.name,
    email: row.email,
    employee: emp,
    role: r,
    hasAccess,
    isSuperAdmin,
    grants,
    enabledModules: hasAccess
      ? resolveEnabledModules(registry, settings)
      : new Set(),
    context,
  };
}
