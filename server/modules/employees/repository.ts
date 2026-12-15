// Database access for employee management. No authorization here: services
// call these after authorize(), inside their transactions.
import "server-only";
import { and, count, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { account, session, user } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import type { Grant } from "@/server/core/authz/authorize";
import { conflict, forbidden } from "@/server/core/authz/errors";
import { grantsBeyondActor } from "@/server/core/authz/escalation";
import { scopeWhere } from "@/server/core/authz/scope";
import type { Registry } from "@/server/core/registry";
import { registeredOnly } from "../access/grants";
import { roleGrants } from "../access/repository";
import { employee } from "../access/schema";
import { employeeInvitation } from "./schema";

export type InvitationRow = typeof employeeInvitation.$inferSelect;

/** An employee joined with their user row. */
export async function findEmployeeInScope(
  tx: DbExecutor,
  actor: Actor,
  viewGrant: Grant,
  employeeUserId: string,
  registry: Registry,
  lock = false,
) {
  const q = tx
    .select({
      userId: employee.userId,
      roleId: employee.roleId,
      status: employee.status,
      isProtected: employee.isProtected,
      jobTitle: employee.jobTitle,
      department: employee.department,
      phone: employee.phone,
      employeeCode: employee.employeeCode,
      startDate: employee.startDate,
      deactivatedAt: employee.deactivatedAt,
      version: employee.version,
      createdAt: employee.createdAt,
      updatedAt: employee.updatedAt,
      name: user.name,
      email: user.email,
    })
    .from(employee)
    .innerJoin(user, eq(user.id, employee.userId))
    .where(
      and(
        eq(employee.userId, employeeUserId),
        scopeWhere(actor, viewGrant, registry),
      ),
    )
    .limit(1);
  const rows = lock ? await q.for("update", { of: employee }) : await q;
  return rows[0];
}

export type EmployeeRecord = NonNullable<
  Awaited<ReturnType<typeof findEmployeeInScope>>
>;

/** The open (neither consumed nor revoked) invitation, if any. */
export async function findOpenInvitation(
  tx: DbExecutor,
  employeeUserId: string,
  lock = false,
): Promise<InvitationRow | undefined> {
  const q = tx
    .select()
    .from(employeeInvitation)
    .where(
      and(
        eq(employeeInvitation.employeeUserId, employeeUserId),
        isNull(employeeInvitation.consumedAt),
        isNull(employeeInvitation.revokedAt),
      ),
    )
    .limit(1);
  const rows = lock ? await q.for("update") : await q;
  return rows[0];
}

export async function revokeOpenInvitation(
  tx: DbExecutor,
  employeeUserId: string,
  revokedBy: string,
): Promise<InvitationRow | undefined> {
  const [row] = await tx
    .update(employeeInvitation)
    .set({ revokedAt: new Date(), revokedBy })
    .where(
      and(
        eq(employeeInvitation.employeeUserId, employeeUserId),
        isNull(employeeInvitation.consumedAt),
        isNull(employeeInvitation.revokedAt),
      ),
    )
    .returning();
  return row;
}

/** Invitations created for the employee within the last `windowMs`. */
export async function recentInvitationCount(
  tx: DbExecutor,
  employeeUserId: string,
  windowMs: number,
): Promise<number> {
  const since = new Date(Date.now() - windowMs);
  const [row] = await tx
    .select({ n: count() })
    .from(employeeInvitation)
    .where(
      and(
        eq(employeeInvitation.employeeUserId, employeeUserId),
        gt(employeeInvitation.createdAt, since),
      ),
    );
  return Number(row?.n ?? 0);
}

export async function hasCredentialAccount(
  tx: DbExecutor,
  userId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: account.id })
    .from(account)
    .where(
      and(eq(account.userId, userId), eq(account.providerId, "credential")),
    )
    .limit(1);
  return !!row;
}

export async function activeSessionCount(
  tx: DbExecutor,
  userId: string,
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(session)
    .where(and(eq(session.userId, userId), gt(session.expiresAt, new Date())));
  return Number(row?.n ?? 0);
}

/** Deletes every session of the user. Returns how many were removed. */
export async function revokeAllSessions(
  tx: DbExecutor,
  userId: string,
): Promise<number> {
  const rows = await tx
    .delete(session)
    .where(eq(session.userId, userId))
    .returning({ id: session.id });
  return rows.length;
}

/** Throws a field conflict if any user already has this email. */
export async function assertEmailAvailable(
  tx: DbExecutor,
  email: string,
  exceptUserId?: string,
): Promise<void> {
  const [row] = await tx
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        sql`lower(${user.email}) = ${email.toLowerCase()}`,
        exceptUserId ? ne(user.id, exceptUserId) : undefined,
      ),
    )
    .limit(1);
  if (row) {
    throw conflict("An account with this email address already exists.", {
      field: "email",
    });
  }
}

export async function assertEmployeeCodeAvailable(
  tx: DbExecutor,
  code: string | null,
  exceptUserId?: string,
): Promise<void> {
  if (!code) return;
  const [row] = await tx
    .select({ id: employee.userId })
    .from(employee)
    .where(
      and(
        sql`lower(${employee.employeeCode}) = ${code.toLowerCase()}`,
        exceptUserId ? ne(employee.userId, exceptUserId) : undefined,
      ),
    )
    .limit(1);
  if (row) {
    throw conflict("Another employee already has this employee code.", {
      field: "employeeCode",
    });
  }
}

/**
 * No one manages an employee whose role holds permissions they do not hold
 * (the same rule as role assignment).
 */
export async function assertRoleWithinActor(
  tx: DbExecutor,
  actor: Actor,
  roleId: string,
  registry: Registry,
  message: string,
): Promise<void> {
  const beyond = grantsBeyondActor(
    actor,
    registeredOnly(await roleGrants(tx, roleId), registry),
    registry,
  );
  if (beyond.length) throw forbidden(message, { permissions: beyond });
}

/**
 * Maps unique violations from a concurrent insert to field errors; anything
 * else is left to translateDbError().
 */
export function uniqueViolationField(
  e: unknown,
): "email" | "employeeCode" | null {
  const err =
    (e as { cause?: { code?: string; constraint?: string } })?.cause ??
    (e as { code?: string; constraint?: string });
  if (err?.code !== "23505") return null;
  if (err.constraint === "user_email_unique") return "email";
  if (err.constraint === "employee_code_lower_uq") return "employeeCode";
  return null;
}
