// Database-level protections from migration 0001. These hold even if a
// service has a bug or someone writes SQL directly.
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { employee, role, rolePermission } from "@/server/modules/access/schema";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return `${err.cause?.message ?? ""} ${err.message ?? ""}`;
  }
  throw new Error("Expected the database to reject the statement");
}

let protectedUserId: string;

beforeEach(async () => {
  await resetDatabase();
  const admin = await createUser("Seed Admin");
  await bootstrapProtectedAdmin(db, admin.email);
  protectedUserId = admin.id;
});

describe("audit_log is append-only", () => {
  it("rejects UPDATE and DELETE", async () => {
    await writeAudit(db, {
      actorUserId: null,
      actorType: "system",
      action: "t",
      entityType: "x",
    });
    expect(
      await pgError(db.update(auditLog).set({ action: "changed" })),
    ).toMatch(/append-only/);
    expect(await pgError(db.delete(auditLog))).toMatch(/append-only/);
  });
});

describe("protected role", () => {
  it("cannot be renamed, deactivated, archived or deleted", async () => {
    const id = await roleIdByKey("super_admin");
    expect(
      await pgError(db.update(role).set({ name: "X" }).where(eq(role.id, id))),
    ).toMatch(/protected role/);
    expect(
      await pgError(
        db.update(role).set({ isActive: false }).where(eq(role.id, id)),
      ),
    ).toMatch(/protected role/);
    expect(await pgError(db.delete(role).where(eq(role.id, id)))).toMatch(
      /protected role|foreign key/,
    );
  });

  it("cannot receive grants", async () => {
    const id = await roleIdByKey("super_admin");
    expect(
      await pgError(
        db
          .insert(rolePermission)
          .values({ roleId: id, permissionKey: "roles.view" }),
      ),
    ).toMatch(/protected role/);
  });

  it("only one protected role can exist and no role can become protected", async () => {
    expect(
      await pgError(
        db
          .insert(role)
          .values({ key: "second", name: "Second", isProtected: true }),
      ),
    ).toMatch(/role_single_protected_uq|duplicate/);
    const dev = await roleIdByKey("developer");
    expect(
      await pgError(
        db.update(role).set({ isProtected: true }).where(eq(role.id, dev)),
      ),
    ).toMatch(/protected role/);
  });

  it("role names are unique ignoring case", async () => {
    expect(
      await pgError(db.insert(role).values({ key: "admin2", name: "ADMIN" })),
    ).toMatch(/role_name_lower_uq|duplicate/);
  });
});

describe("protected account", () => {
  it("cannot be reassigned, deactivated, unprotected or removed", async () => {
    const dev = await roleIdByKey("developer");
    const where = eq(employee.userId, protectedUserId);
    expect(
      await pgError(db.update(employee).set({ roleId: dev }).where(where)),
    ).toMatch(/protected account/);
    expect(
      await pgError(
        db.update(employee).set({ status: "inactive" }).where(where),
      ),
    ).toMatch(/protected account|employee_protected_active_ck/);
    expect(
      await pgError(
        db.update(employee).set({ isProtected: false }).where(where),
      ),
    ).toMatch(/protected account/);
    expect(await pgError(db.delete(employee).where(where))).toMatch(
      /protected account/,
    );
  });

  it("its user row cannot be deleted while it is an employee", async () => {
    expect(
      await pgError(db.delete(user).where(eq(user.id, protectedUserId))),
    ).toMatch(/foreign key|violates/);
  });

  it("no other employee can hold the protected role", async () => {
    const other = await createUser();
    const sa = await roleIdByKey("super_admin");
    expect(
      await pgError(
        db.insert(employee).values({ userId: other.id, roleId: sa }),
      ),
    ).toMatch(/Only the protected account/);
    const emp = await createEmployee("developer");
    expect(
      await pgError(
        db
          .update(employee)
          .set({ roleId: sa })
          .where(eq(employee.userId, emp.id)),
      ),
    ).toMatch(/Only the protected account/);
  });

  it("only one protected account can exist", async () => {
    const other = await createUser();
    const sa = await roleIdByKey("super_admin");
    expect(
      await pgError(
        db
          .insert(employee)
          .values({ userId: other.id, roleId: sa, isProtected: true }),
      ),
    ).toMatch(/employee_single_protected_uq|duplicate/);
  });
});

describe("every employee keeps exactly one active role", () => {
  it("a role with employees cannot be deactivated or archived", async () => {
    await createEmployee("developer");
    const dev = await roleIdByKey("developer");
    expect(
      await pgError(
        db.update(role).set({ isActive: false }).where(eq(role.id, dev)),
      ),
    ).toMatch(/still has employees/);
    expect(
      await pgError(
        db
          .update(role)
          .set({ isActive: false, archivedAt: new Date() })
          .where(eq(role.id, dev)),
      ),
    ).toMatch(/still has employees/);
  });

  it("an inactive or archived role cannot be assigned", async () => {
    const inactive = await createRoleWithGrants("inactive_role", [], {
      isActive: false,
    });
    const u = await createUser();
    expect(
      await pgError(
        db.insert(employee).values({ userId: u.id, roleId: inactive.id }),
      ),
    ).toMatch(/not assignable/);
  });

  it("an archived role must be inactive", async () => {
    const r = await createRoleWithGrants("arch", []);
    expect(
      await pgError(
        db
          .update(role)
          .set({ archivedAt: new Date() })
          .where(eq(role.id, r.id)),
      ),
    ).toMatch(/role_archived_inactive_ck/);
  });

  it("an employee cannot exist without a role", async () => {
    const u = await createUser();
    expect(
      await pgError(
        db.execute(
          sql`insert into employee (user_id, role_id) values (${u.id}, null)`,
        ),
      ),
    ).toMatch(/null value/);
  });
});
