// Employee listing and role assignment. Creation, profile edits, invitations
// and status changes are in server/modules/employees.
import "server-only";
import {
  type SQL,
  and,
  asc,
  count,
  eq,
  ilike,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { writeAudit } from "@/server/core/audit/write";
import { type Actor, lockActor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import {
  AppError,
  conflict,
  forbidden,
  notFound,
} from "@/server/core/authz/errors";
import { grantsBeyondActor } from "@/server/core/authz/escalation";
import { scopeWhere } from "@/server/core/authz/scope";
import { appRegistry, type Registry } from "@/server/core/registry";
import {
  auditContext,
  parseInput,
  translateDbError,
} from "@/server/core/service-utils";
import { registeredOnly } from "./grants";
import {
  assertAdministratorInvariant,
  findRole,
  roleGrants,
} from "./repository";
import { employeeInvitation } from "../employees/schema";
import type { EmployeeListStatus } from "../employees/validation";
import { type EmployeeStatus, employee, role } from "./schema";
import {
  assignRoleSchema,
  listEmployeesSchema,
  roleIdSchema,
} from "./validation";

export const EMPLOYEE_PAGE_SIZE = 50;

export interface EmployeeRow {
  userId: string;
  name: string;
  email: string;
  status: EmployeeStatus;
  /** Status as shown: "invited" with an expired or missing link is "expired". */
  displayStatus: EmployeeListStatus;
  isProtected: boolean;
  roleId: string;
  roleName: string;
  roleIsProtected: boolean;
  jobTitle: string | null;
  department: string | null;
  employeeCode: string | null;
  invitationExpiresAt: Date | null;
  invitationSendFailed: boolean;
  updatedAt: Date;
}

// The open invitation (at most one per employee: partial unique index).
const openInvitationJoin = and(
  eq(employeeInvitation.employeeUserId, employee.userId),
  isNull(employeeInvitation.consumedAt),
  isNull(employeeInvitation.revokedAt),
);

function statusCondition(status: EmployeeListStatus): SQL | undefined {
  switch (status) {
    case "active":
    case "inactive":
      return eq(employee.status, status);
    case "invited":
      return and(
        eq(employee.status, "invited"),
        sql`${employeeInvitation.expiresAt} > now()`,
      );
    case "expired":
      return and(
        eq(employee.status, "invited"),
        or(
          isNull(employeeInvitation.id),
          sql`${employeeInvitation.expiresAt} <= now()`,
        ),
      );
  }
}

export async function listEmployees(
  actor: Actor,
  input: unknown = {},
  registry: Registry = appRegistry,
): Promise<{
  rows: EmployeeRow[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const grant = authorize(actor, "employees.view", registry);
  const { search, roleId, status, page } = parseInput(
    listEmployeesSchema,
    input,
  );

  const conditions = [scopeWhere(actor, grant, registry)];
  if (roleId) conditions.push(eq(employee.roleId, roleId));
  if (status) conditions.push(statusCondition(status));
  if (search) {
    const term = `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conditions.push(
      or(
        ilike(user.name, term),
        ilike(user.email, term),
        ilike(employee.employeeCode, term),
        ilike(employee.jobTitle, term),
        ilike(employee.department, term),
      ),
    );
  }
  const where = and(...conditions.filter((c) => c !== undefined));

  const [{ total }] = await db
    .select({ total: count() })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .leftJoin(employeeInvitation, openInvitationJoin)
    .where(where);

  const raw = await db
    .select({
      userId: employee.userId,
      name: user.name,
      email: user.email,
      status: employee.status,
      isProtected: employee.isProtected,
      roleId: role.id,
      roleName: role.name,
      roleIsProtected: role.isProtected,
      jobTitle: employee.jobTitle,
      department: employee.department,
      employeeCode: employee.employeeCode,
      invitationExpiresAt: employeeInvitation.expiresAt,
      invitationSendFailed: employeeInvitation.lastSendFailed,
      updatedAt: employee.updatedAt,
    })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .innerJoin(role, eq(role.id, employee.roleId))
    .leftJoin(employeeInvitation, openInvitationJoin)
    .where(where)
    .orderBy(sql`${employee.isProtected} desc`, asc(user.name))
    .limit(EMPLOYEE_PAGE_SIZE)
    .offset((page - 1) * EMPLOYEE_PAGE_SIZE);

  const now = Date.now();
  const rows: EmployeeRow[] = raw.map((r) => ({
    ...r,
    invitationSendFailed: r.invitationSendFailed === true,
    displayStatus:
      r.status === "invited" &&
      (!r.invitationExpiresAt || r.invitationExpiresAt.getTime() <= now)
        ? "expired"
        : r.status,
  }));

  return { rows, total: Number(total), page, pageSize: EMPLOYEE_PAGE_SIZE };
}

/** Members of one role, within the actor's employees.view scope. */
export async function listRoleMembers(
  actor: Actor,
  roleId: unknown,
  registry: Registry = appRegistry,
) {
  const id = parseInput(roleIdSchema, roleId);
  return listEmployees(actor, { roleId: id }, registry);
}

/**
 * Roles the actor may hand out: active, not archived, not protected, and no
 * wider than the actor's own permissions. No authorization check: callers
 * authorize first (listAssignableRoles, listCreatableRoles).
 */
export async function rolesWithinActor(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{ id: string; name: string; description: string | null }[]> {
  const candidates = await db
    .select({ id: role.id, name: role.name, description: role.description })
    .from(role)
    .where(
      and(
        eq(role.isActive, true),
        isNull(role.archivedAt),
        eq(role.isProtected, false),
      ),
    )
    .orderBy(asc(role.name));
  const out = [];
  for (const c of candidates) {
    const grants = registeredOnly(await roleGrants(db, c.id), registry);
    if (grantsBeyondActor(actor, grants, registry).length === 0) out.push(c);
  }
  return out;
}

/** Roles the actor may assign to an existing employee. */
export async function listAssignableRoles(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{ id: string; name: string; description: string | null }[]> {
  authorize(actor, "employees.assign_role", registry);
  return rolesWithinActor(actor, registry);
}

export async function assignRole(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ changed: boolean }> {
  authorize(actor, "employees.assign_role", registry);
  authorize(actor, "employees.view", registry);
  const data = parseInput(assignRoleSchema, input);

  try {
    return await db.transaction(async (tx) => {
      // The actor's access as it is now, locked until commit.
      const me = await lockActor(tx, actor, registry);
      authorize(me, "employees.assign_role", registry);
      const viewGrant = authorize(me, "employees.view", registry);
      // The target must be visible within the actor's employees.view scope.
      const scope = scopeWhere(me, viewGrant, registry);
      const [target] = await tx
        .select()
        .from(employee)
        .where(and(eq(employee.userId, data.employeeUserId), scope))
        .limit(1)
        .for("update");
      if (!target) throw notFound("Employee not found.");
      if (target.userId === actor.userId) {
        throw forbidden("You cannot change your own role.");
      }
      if (target.isProtected) {
        throw forbidden(
          "The protected administrator's role cannot be changed.",
        );
      }
      if (target.roleId !== data.expectedCurrentRoleId) {
        throw conflict(
          "This employee's role was changed by someone else. Reload and try again.",
        );
      }
      if (target.roleId === data.roleId) return { changed: false };

      // Lock the new role so it cannot be archived or deactivated mid-assign.
      const next = await findRole(tx, data.roleId, "share");
      if (!next) throw notFound("Role not found.");
      if (next.isProtected)
        throw forbidden("The Super Admin role cannot be assigned.");
      if (!next.isActive || next.archivedAt) {
        throw conflict("Only active roles can be assigned.");
      }
      const current = await findRole(tx, target.roleId);

      const nextBeyond = grantsBeyondActor(
        me,
        registeredOnly(await roleGrants(tx, next.id), registry),
        registry,
      );
      if (nextBeyond.length) {
        throw forbidden(
          "You cannot assign a role with permissions you do not hold.",
          {
            permissions: nextBeyond,
          },
        );
      }
      const currentBeyond = grantsBeyondActor(
        me,
        registeredOnly(await roleGrants(tx, target.roleId), registry),
        registry,
      );
      if (currentBeyond.length) {
        throw forbidden(
          "This employee's current role has permissions you do not hold, so you cannot change it.",
          { permissions: currentBeyond },
        );
      }

      await tx
        .update(employee)
        .set({
          roleId: next.id,
          updatedBy: actor.userId,
          updatedAt: new Date(),
        })
        .where(eq(employee.userId, target.userId));

      await writeAudit(tx, {
        actorUserId: actor.userId,
        actorType: "employee",
        action: "employee.role_assigned",
        entityType: "employee",
        entityId: target.userId,
        before: { roleId: target.roleId, roleName: current?.name ?? null },
        after: { roleId: next.id, roleName: next.name },
        context: auditContext(actor),
      });

      await assertAdministratorInvariant(tx);
      return { changed: true };
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    translateDbError(e);
  }
}

/**
 * User IDs whose role this actor may change (for enabling buttons). A hint
 * only: assignRole() re-checks everything.
 */
export async function changeableEmployees(
  actor: Actor,
  rows: readonly Pick<EmployeeRow, "userId" | "isProtected" | "roleId">[],
  registry: Registry = appRegistry,
): Promise<string[]> {
  if (!can(actor, "employees.assign_role", registry)) return [];
  const out: string[] = [];
  const cache = new Map<string, boolean>();
  for (const r of rows) {
    if (r.isProtected || r.userId === actor.userId) continue;
    if (!cache.has(r.roleId)) {
      const grants = registeredOnly(await roleGrants(db, r.roleId), registry);
      cache.set(
        r.roleId,
        grantsBeyondActor(actor, grants, registry).length === 0,
      );
    }
    if (cache.get(r.roleId)) out.push(r.userId);
  }
  return out;
}

/**
 * Roles offered as a filter on the employee directory: every role that
 * currently has employees, plus every non-archived role. Names only.
 */
export async function listRoleFilterOptions(
  actor: Actor,
  registry: Registry = appRegistry,
): Promise<{ id: string; name: string }[]> {
  authorize(actor, "employees.view", registry);
  return db
    .select({ id: role.id, name: role.name })
    .from(role)
    .where(
      or(
        isNull(role.archivedAt),
        sql`exists (select 1 from ${employee} where ${employee.roleId} = ${role.id})`,
      ),
    )
    .orderBy(asc(role.name));
}
