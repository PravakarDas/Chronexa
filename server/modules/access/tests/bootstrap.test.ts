import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { account, session, user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import {
  BootstrapError,
  bootstrapProtectedAdmin,
} from "@/server/modules/access/bootstrap";
import { employee, role } from "@/server/modules/access/schema";
import { resetDatabase } from "@/test/db";
import { createEmployee, createSession, createUser } from "@/test/fixtures";

beforeEach(resetDatabase);

describe("bootstrapProtectedAdmin", () => {
  it("makes the seeded user the protected Super Admin and audits it", async () => {
    const admin = await createUser("Seed Admin");
    await db.insert(account).values({
      userId: admin.id,
      accountId: admin.id,
      providerId: "credential",
      password: "hash-placeholder",
    });
    const s = await createSession(admin.id);

    const result = await bootstrapProtectedAdmin(db, admin.email.toUpperCase());
    expect(result).toEqual({ status: "created", userId: admin.id });

    const [emp] = await db
      .select({
        isProtected: employee.isProtected,
        status: employee.status,
        roleProtected: role.isProtected,
      })
      .from(employee)
      .innerJoin(role, eq(role.id, employee.roleId))
      .where(eq(employee.userId, admin.id));
    expect(emp).toEqual({
      isProtected: true,
      status: "active",
      roleProtected: true,
    });

    // User, account and session rows are untouched.
    const [u] = await db.select().from(user).where(eq(user.id, admin.id));
    expect(u).toEqual(admin);
    expect(
      await db.select().from(account).where(eq(account.userId, admin.id)),
    ).toHaveLength(1);
    expect(
      (await db.select().from(session).where(eq(session.id, s.id)))[0].token,
    ).toBe(s.token);

    const audits = await db.select().from(auditLog);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "access.bootstrap",
      actorType: "system",
      entityType: "employee",
      entityId: admin.id,
    });
  });

  it("is safe to run more than once", async () => {
    const admin = await createUser("Seed Admin");
    await bootstrapProtectedAdmin(db, admin.email);
    expect(await bootstrapProtectedAdmin(db, admin.email)).toEqual({
      status: "already-bootstrapped",
      userId: admin.id,
    });
    expect(await db.select().from(employee)).toHaveLength(1);
    expect(await db.select().from(auditLog)).toHaveLength(1);
  });

  it("runs safely when called concurrently", async () => {
    const admin = await createUser("Seed Admin");
    const results = await Promise.all(
      Array.from({ length: 5 }, () => bootstrapProtectedAdmin(db, admin.email)),
    );
    expect(results.filter((r) => r.status === "created")).toHaveLength(1);
    expect(await db.select().from(employee)).toHaveLength(1);
  });

  it("refuses an unknown email", async () => {
    await expect(
      bootstrapProtectedAdmin(db, "nobody@example.test"),
    ).rejects.toThrow(BootstrapError);
  });

  it("refuses when another account is already protected", async () => {
    const first = await createUser();
    await bootstrapProtectedAdmin(db, first.email);
    const second = await createUser();
    await expect(bootstrapProtectedAdmin(db, second.email)).rejects.toThrow(
      /different account/,
    );
  });

  it("refuses a user who is already an ordinary employee", async () => {
    const emp = await createEmployee("developer");
    await expect(bootstrapProtectedAdmin(db, emp.email)).rejects.toThrow(
      /non-protected/,
    );
  });
});
