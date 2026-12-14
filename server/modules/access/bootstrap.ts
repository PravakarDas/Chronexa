// Makes the existing seeded administrator the protected Super Admin.
// Idempotent; never creates, deletes or modifies the user, account or
// session rows. No "server-only" import: used by scripts/bootstrap-access.ts.
import { eq, sql } from "drizzle-orm";
import type { Database } from "../../../db";
import { user } from "../../../db/schema";
import { writeAudit } from "../../core/audit/write";
import { employee, role } from "./schema";

export type BootstrapResult =
  | { status: "created"; userId: string }
  | { status: "already-bootstrapped"; userId: string };

export class BootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BootstrapError";
  }
}

export async function bootstrapProtectedAdmin(
  database: Database,
  email: string,
): Promise<BootstrapResult> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new BootstrapError("No administrator email given.");

  return database.transaction(async (tx) => {
    // Serialise concurrent bootstrap runs.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('chronexa:access-bootstrap'))`,
    );

    const [admin] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, normalized))
      .limit(1);
    if (!admin) {
      throw new BootstrapError(
        "The seeded administrator was not found. Run pnpm db:seed first.",
      );
    }

    const [existingProtected] = await tx
      .select({ userId: employee.userId })
      .from(employee)
      .where(eq(employee.isProtected, true))
      .limit(1);
    if (existingProtected) {
      if (existingProtected.userId === admin.id) {
        return { status: "already-bootstrapped", userId: admin.id } as const;
      }
      throw new BootstrapError(
        "A different account is already the protected administrator.",
      );
    }

    const [existingEmployee] = await tx
      .select({ userId: employee.userId })
      .from(employee)
      .where(eq(employee.userId, admin.id))
      .limit(1);
    if (existingEmployee) {
      throw new BootstrapError(
        "The seeded administrator already has a non-protected employee record.",
      );
    }

    // Identified by the protected flag, not by name.
    const [protectedRole] = await tx
      .select({ id: role.id, key: role.key })
      .from(role)
      .where(eq(role.isProtected, true))
      .limit(1);
    if (!protectedRole) {
      throw new BootstrapError(
        "The protected role does not exist. Run pnpm db:migrate first.",
      );
    }

    await tx.insert(employee).values({
      userId: admin.id,
      roleId: protectedRole.id,
      status: "active",
      isProtected: true,
    });

    await writeAudit(tx, {
      actorUserId: null,
      actorType: "system",
      action: "access.bootstrap",
      entityType: "employee",
      entityId: admin.id,
      before: null,
      after: {
        userId: admin.id,
        roleId: protectedRole.id,
        roleKey: protectedRole.key,
        status: "active",
        isProtected: true,
      },
      context: { via: "cli" },
    });

    return { status: "created", userId: admin.id } as const;
  });
}
