// Employee management services against chronexa_test: creation, profile
// edits, status changes, permissions, escalation and audit.
import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { account, session, user } from "@/db/schema";
import { auditLog } from "@/server/core/audit/schema";
import { loadActor } from "@/server/core/authz/actor";
import { can } from "@/server/core/authz/authorize";
import { listEmployees } from "@/server/modules/access/assignment-service";
import { archiveRole, createRole } from "@/server/modules/access/role-service";
import { employee } from "@/server/modules/access/schema";
import { listEmployeeActivity } from "@/server/modules/employees/activity-service";
import {
  activateEmployee,
  createEmployee as createEmployeeService,
  deactivateEmployee,
  getEmployee,
  updateEmployee,
} from "@/server/modules/employees/employee-service";
import { employeeInvitation } from "@/server/modules/employees/schema";
import { hashInvitationToken } from "@/server/modules/employees/tokens";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";
import { installOutbox } from "@/test/mail";

const outbox = installOutbox();

const HR_GRANTS = [
  ["employees.view", "all"],
  ["employees.create", null],
  ["employees.invite", null],
  ["employees.update", null],
  ["employees.assign_role", null],
  ["employees.deactivate", null],
  ["employees.activate", null],
  ["employees.view_activity", "all"],
] as const;

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let hr: Awaited<ReturnType<typeof actorOf>>;
let devRole: string;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  await createRoleWithGrants("hr", HR_GRANTS);
  hr = await actorOf((await createEmployee("hr")).id);
  devRole = await roleIdByKey("developer");
});

const newHire = (over: Record<string, unknown> = {}) => ({
  name: "Nadia Rahman",
  email: "Nadia.Rahman@Example.test",
  roleId: devRole,
  jobTitle: "Zoho Developer",
  department: "Delivery",
  phone: "+880 1712-345678",
  employeeCode: "EMP-001",
  startDate: "2026-01-15",
  ...over,
});

async function employeeRow(userId: string) {
  const [row] = await db
    .select()
    .from(employee)
    .where(eq(employee.userId, userId));
  return row;
}

async function auditFor(userId: string) {
  return db
    .select()
    .from(auditLog)
    .where(
      and(eq(auditLog.entityType, "employee"), eq(auditLog.entityId, userId)),
    );
}

describe("permissions", () => {
  it("no preset role except Super Admin receives the new actions", () => {
    for (const key of [
      "employees.create",
      "employees.update",
      "employees.invite",
      "employees.deactivate",
      "employees.activate",
      "employees.view_activity",
    ]) {
      expect(can(ctx.superAdmin, key)).toBe(true);
      expect(can(ctx.admin, key)).toBe(false);
      expect(can(ctx.manager, key)).toBe(false);
      expect(can(ctx.developer, key)).toBe(false);
    }
    // The existing key is unchanged and still held by the Admin preset.
    expect(can(ctx.admin, "employees.assign_role")).toBe(true);
  });

  it("admin preset is denied every new mutation", async () => {
    expect(await errorCode(createEmployeeService(ctx.admin, newHire()))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(
        deactivateEmployee(ctx.admin, {
          employeeUserId: ctx.users.developer.id,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("create requires invite", async () => {
    await createRoleWithGrants("creator", [
      ["employees.view", "all"],
      ["employees.create", null],
    ]);
    const a = await actorOf((await createEmployee("creator")).id);
    expect(await errorCode(createEmployeeService(a, newHire()))).toBe(
      "MISSING_PREREQUISITE",
    );
  });

  it("own scope cannot reach other employees", async () => {
    await createRoleWithGrants("selfish", [
      ["employees.view", "own"],
      ["employees.update", null],
      ["employees.deactivate", null],
      ["employees.view_activity", "own"],
    ]);
    const a = await actorOf((await createEmployee("selfish")).id);
    const target = ctx.users.developer.id;
    expect(await errorCode(getEmployee(a, target))).toBe("NOT_FOUND");
    expect(
      await errorCode(
        updateEmployee(a, {
          employeeUserId: target,
          expectedVersion: 1,
          name: "X Y",
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        deactivateEmployee(a, { employeeUserId: target, expectedVersion: 1 }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(listEmployeeActivity(a, { employeeUserId: target })),
    ).toBe("NOT_FOUND");
    // Their own record and history are visible.
    expect((await getEmployee(a, a.userId)).userId).toBe(a.userId);
    expect(
      await errorCode(listEmployeeActivity(a, { employeeUserId: a.userId })),
    ).toBe("OK");
  });
});

describe("creating an employee", () => {
  it("creates user, employee and invitation, sends one email, audits without secrets", async () => {
    const res = await createEmployeeService(hr, newHire());
    expect(res.invitationSent).toBe(true);

    const [u] = await db.select().from(user).where(eq(user.id, res.userId));
    expect(u.email).toBe("nadia.rahman@example.test");
    expect(u.emailVerified).toBe(false);
    expect(
      await db.select().from(account).where(eq(account.userId, res.userId)),
    ).toEqual([]);

    const emp = await employeeRow(res.userId);
    expect(emp).toMatchObject({
      status: "invited",
      roleId: devRole,
      jobTitle: "Zoho Developer",
      phone: "+880 1712-345678",
      employeeCode: "EMP-001",
      startDate: "2026-01-15",
      version: 1,
      createdBy: hr.userId,
    });

    expect(outbox.messages).toHaveLength(1);
    expect(outbox.last().to).toBe("nadia.rahman@example.test");
    const token = outbox.lastToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(outbox.last().text).toContain(`/invite#token=${token}`);

    const [inv] = await db
      .select()
      .from(employeeInvitation)
      .where(eq(employeeInvitation.employeeUserId, res.userId));
    expect(inv.tokenHash).toBe(hashInvitationToken(token));
    expect(inv.tokenHash).not.toContain(token);
    expect(inv.lastSendFailed).toBe(false);
    expect(inv.lastSentAt).not.toBeNull();
    const hours =
      (inv.expiresAt.getTime() - inv.createdAt.getTime()) / 3_600_000;
    expect(Math.round(hours)).toBe(72);

    const entries = await auditFor(res.userId);
    expect(entries.map((e) => e.action).sort()).toEqual([
      "employee.created",
      "employee.invitation_sent",
    ]);
    const all = JSON.stringify(await db.select().from(auditLog));
    expect(all).not.toContain(token);
    expect(all).not.toContain(inv.tokenHash);
  });

  it("rejects duplicate emails case-insensitively, including non-employee users", async () => {
    await createEmployeeService(hr, newHire());
    const dup = await createEmployeeService(
      hr,
      newHire({ email: "NADIA.rahman@example.TEST", employeeCode: null }),
    ).catch((e) => e);
    expect(dup.code).toBe("CONFLICT");
    expect(dup.details).toEqual({ field: "email" });

    const outsider = await createUser("Outsider");
    expect(
      await errorCode(
        createEmployeeService(
          hr,
          newHire({ email: outsider.email.toUpperCase(), employeeCode: null }),
        ),
      ),
    ).toBe("CONFLICT");
  });

  it("rejects a duplicate employee code case-insensitively", async () => {
    await createEmployeeService(hr, newHire());
    const e = await createEmployeeService(
      hr,
      newHire({ email: "other@example.test", employeeCode: "emp-001" }),
    ).catch((x) => x);
    expect(e.code).toBe("CONFLICT");
    expect(e.details).toEqual({ field: "employeeCode" });
  });

  it("two concurrent creates with the same email: exactly one succeeds", async () => {
    const results = await Promise.all([
      errorCode(createEmployeeService(hr, newHire({ employeeCode: null }))),
      errorCode(
        createEmployeeService(ctx.superAdmin, newHire({ employeeCode: null })),
      ),
    ]);
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
    const rows = await db
      .select()
      .from(user)
      .where(eq(user.email, "nadia.rahman@example.test"));
    expect(rows).toHaveLength(1);
  });

  it("validates input", async () => {
    for (const bad of [
      { name: "" },
      { email: "not-an-email" },
      { phone: "12" },
      { phone: "+1 (555) 01" },
      { phone: "+12345678901234567" },
      { phone: "call me" },
      { startDate: "2026-02-31" },
      { startDate: "15/01/2026" },
      { employeeCode: "-bad" },
      { jobTitle: "<script>" },
    ]) {
      expect(await errorCode(createEmployeeService(hr, newHire(bad)))).toBe(
        "VALIDATION",
      );
    }
  });

  it("accepts international phone formats and empty optional fields", async () => {
    let i = 0;
    for (const phone of [
      "+44 20 7946 0958",
      "+1 (415) 555-0132",
      "01712345678",
      "+91.98765.43210",
    ]) {
      i += 1;
      expect(
        await errorCode(
          createEmployeeService(
            hr,
            newHire({ email: `p${i}@example.test`, phone, employeeCode: null }),
          ),
        ),
      ).toBe("OK");
    }
    const r = await createEmployeeService(hr, {
      name: "Only Required",
      email: "only@example.test",
      roleId: devRole,
      jobTitle: "",
      phone: "  ",
    });
    expect(await employeeRow(r.userId)).toMatchObject({
      jobTitle: null,
      department: null,
      phone: null,
      employeeCode: null,
      startDate: null,
    });
  });

  it("assigns exactly one assignable role within the actor's permissions", async () => {
    const sa = await roleIdByKey("super_admin");
    expect(
      await errorCode(
        createEmployeeService(ctx.superAdmin, newHire({ roleId: sa })),
      ),
    ).toBe("FORBIDDEN");
    // HR does not hold the Admin preset's permissions.
    expect(
      await errorCode(
        createEmployeeService(
          hr,
          newHire({ roleId: await roleIdByKey("admin") }),
        ),
      ),
    ).toBe("FORBIDDEN");
    const r = await createRole(ctx.superAdmin, { name: "Soon archived" });
    await archiveRole(ctx.superAdmin, { roleId: r.id, expectedVersion: 1 });
    expect(
      await errorCode(createEmployeeService(hr, newHire({ roleId: r.id }))),
    ).toBe("CONFLICT");
    // Nothing was created by the rejected attempts.
    expect(
      await db
        .select()
        .from(user)
        .where(eq(user.email, "nadia.rahman@example.test")),
    ).toEqual([]);
  });

  it("keeps the employee when the email cannot be sent and records the failure", async () => {
    outbox.failing = true;
    const res = await createEmployeeService(hr, newHire());
    expect(res.invitationSent).toBe(false);
    expect((await employeeRow(res.userId)).status).toBe("invited");
    const [inv] = await db
      .select()
      .from(employeeInvitation)
      .where(eq(employeeInvitation.employeeUserId, res.userId));
    expect(inv.lastSendFailed).toBe(true);
    expect((await auditFor(res.userId)).map((e) => e.action)).toContain(
      "employee.invitation_send_failed",
    );
    const listed = await listEmployees(hr, { search: "Nadia" });
    expect(listed.rows[0]).toMatchObject({
      displayStatus: "invited",
      invitationSendFailed: true,
    });
  });
});

describe("editing an employee", () => {
  it("updates profile fields with optimistic locking and audits only changes", async () => {
    const { userId } = await createEmployeeService(hr, newHire());
    const res = await updateEmployee(hr, {
      employeeUserId: userId,
      expectedVersion: 1,
      name: "Nadia R. Khan",
      jobTitle: "Senior Zoho Developer",
      department: "Delivery",
      phone: "+880 1712-345678",
      employeeCode: "EMP-001",
      startDate: "2026-01-15",
    });
    expect(res).toEqual({
      changed: true,
      version: 2,
      invitationRevoked: false,
    });
    const [entry] = (await auditFor(userId)).filter(
      (e) => e.action === "employee.updated",
    );
    expect(entry.before).toEqual({
      name: "Nadia Rahman",
      jobTitle: "Zoho Developer",
    });
    expect(entry.after).toEqual({
      name: "Nadia R. Khan",
      jobTitle: "Senior Zoho Developer",
    });

    expect(
      await errorCode(
        updateEmployee(hr, {
          employeeUserId: userId,
          expectedVersion: 1,
          name: "Late Edit",
        }),
      ),
    ).toBe("CONFLICT");
    // No-op edit.
    const same = await updateEmployee(hr, {
      employeeUserId: userId,
      expectedVersion: 2,
      name: "Nadia R. Khan",
      jobTitle: "Senior Zoho Developer",
      department: "Delivery",
      phone: "+880 1712-345678",
      employeeCode: "EMP-001",
      startDate: "2026-01-15",
    });
    expect(same.changed).toBe(false);
  });

  it("changes the email only while the invitation is pending, revoking the old link", async () => {
    const { userId } = await createEmployeeService(hr, newHire());
    const res = await updateEmployee(hr, {
      ...newHire(),
      roleId: undefined,
      employeeUserId: userId,
      expectedVersion: 1,
      email: "nadia.new@example.test",
    });
    expect(res.invitationRevoked).toBe(true);
    const [u] = await db.select().from(user).where(eq(user.id, userId));
    expect(u.email).toBe("nadia.new@example.test");
    const open = await db
      .select()
      .from(employeeInvitation)
      .where(
        and(
          eq(employeeInvitation.employeeUserId, userId),
          isNull(employeeInvitation.revokedAt),
          isNull(employeeInvitation.consumedAt),
        ),
      );
    expect(open).toEqual([]);

    // Active employees: email is locked.
    const dev = ctx.users.developer.id;
    const e = await updateEmployee(hr, {
      employeeUserId: dev,
      expectedVersion: 1,
      name: ctx.users.developer.name,
      email: "changed@example.test",
    }).catch((x) => x);
    expect(e.code).toBe("FORBIDDEN");
  });

  it("protects the Super Admin, self-edits and higher roles", async () => {
    const sa = ctx.users.superAdmin.id;
    expect(
      await errorCode(
        updateEmployee(hr, {
          employeeUserId: sa,
          expectedVersion: 1,
          name: "Hacked",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateEmployee(hr, {
          employeeUserId: hr.userId,
          expectedVersion: 1,
          name: "Self Edit",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateEmployee(hr, {
          employeeUserId: ctx.users.admin.id,
          expectedVersion: 1,
          name: "Admin Renamed",
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("the Super Admin edits their own profile but not their email", async () => {
    const sa = ctx.users.superAdmin;
    const ok = await updateEmployee(ctx.superAdmin, {
      employeeUserId: sa.id,
      expectedVersion: 1,
      name: sa.name,
      jobTitle: "Managing Director",
    });
    expect(ok.changed).toBe(true);
    expect(
      await errorCode(
        updateEmployee(ctx.superAdmin, {
          employeeUserId: sa.id,
          expectedVersion: 2,
          name: sa.name,
          email: "new-sa@example.test",
        }),
      ),
    ).toBe("FORBIDDEN");
    const row = await employeeRow(sa.id);
    expect(row).toMatchObject({
      isProtected: true,
      status: "active",
      jobTitle: "Managing Director",
    });
  });
});

describe("deactivating and activating", () => {
  async function addSessions(userId: string, n: number) {
    for (let i = 0; i < n; i += 1) {
      await db.insert(session).values({
        userId,
        token: `t-${userId}-${i}-${Math.random()}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    }
  }

  it("deactivation revokes every session in the same change and removes access", async () => {
    const dev = ctx.users.developer.id;
    await addSessions(dev, 3);
    const res = await deactivateEmployee(hr, {
      employeeUserId: dev,
      expectedVersion: 1,
    });
    expect(res).toEqual({
      version: 2,
      sessionsRevoked: 3,
      projectsTransferred: 0,
    });
    expect(
      await db.select().from(session).where(eq(session.userId, dev)),
    ).toEqual([]);
    const a = await loadActor(db, dev, { via: "test" });
    expect(a?.hasAccess).toBe(false);
    const row = await employeeRow(dev);
    expect(row.status).toBe("inactive");
    expect(row.deactivatedBy).toBe(hr.userId);
    const [entry] = (await auditFor(dev)).filter(
      (e) => e.action === "employee.deactivated",
    );
    expect(entry.after).toMatchObject({
      status: "inactive",
      sessionsRevoked: 3,
    });
  });

  it("refuses self, the Super Admin, higher roles and stale versions", async () => {
    expect(
      await errorCode(
        deactivateEmployee(hr, {
          employeeUserId: hr.userId,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateEmployee(ctx.superAdmin, {
          employeeUserId: ctx.users.superAdmin.id,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateEmployee(hr, {
          employeeUserId: ctx.users.admin.id,
          expectedVersion: 1,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        deactivateEmployee(hr, {
          employeeUserId: ctx.users.developer.id,
          expectedVersion: 9,
        }),
      ),
    ).toBe("CONFLICT");
    // The Super Admin's account is untouched.
    expect(await employeeRow(ctx.users.superAdmin.id)).toMatchObject({
      status: "active",
      isProtected: true,
    });
  });

  it("deactivating an invited employee cancels the invitation; activation returns them to invited", async () => {
    const { userId } = await createEmployeeService(hr, newHire());
    const token = outbox.lastToken();
    await deactivateEmployee(hr, {
      employeeUserId: userId,
      expectedVersion: 1,
    });
    const [inv] = await db
      .select()
      .from(employeeInvitation)
      .where(eq(employeeInvitation.tokenHash, hashInvitationToken(token)));
    expect(inv.revokedAt).not.toBeNull();
    const res = await activateEmployee(hr, {
      employeeUserId: userId,
      expectedVersion: 2,
    });
    expect(res).toEqual({ version: 3, status: "invited" });
    const listed = await listEmployees(hr, { status: "expired" });
    expect(listed.rows.map((r) => r.userId)).toEqual([userId]);
  });

  it("activation restores access for an employee with a password", async () => {
    const dev = ctx.users.developer.id;
    await db.insert(account).values({
      userId: dev,
      accountId: dev,
      providerId: "credential",
      password: "x",
    });
    await deactivateEmployee(hr, { employeeUserId: dev, expectedVersion: 1 });
    expect(
      await errorCode(
        activateEmployee(hr, { employeeUserId: dev, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
    const res = await activateEmployee(hr, {
      employeeUserId: dev,
      expectedVersion: 2,
    });
    expect(res.status).toBe("active");
    expect((await loadActor(db, dev, { via: "test" }))?.hasAccess).toBe(true);
    expect(
      await errorCode(
        activateEmployee(hr, { employeeUserId: dev, expectedVersion: 3 }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("directory and activity", () => {
  it("filters by status, role and search", async () => {
    await createEmployeeService(hr, newHire());
    await deactivateEmployee(hr, {
      employeeUserId: ctx.users.developer.id,
      expectedVersion: 1,
    });
    const ids = async (input: Record<string, unknown>) =>
      (await listEmployees(hr, input)).rows.map((r) => r.name);
    expect(await ids({ status: "invited" })).toEqual(["Nadia Rahman"]);
    expect(await ids({ status: "inactive" })).toEqual([
      ctx.users.developer.name,
    ]);
    expect(await ids({ search: "emp-001" })).toEqual(["Nadia Rahman"]);
    expect(await ids({ search: "delivery" })).toEqual(["Nadia Rahman"]);
    expect((await ids({ status: "active" })).length).toBe(4);
    expect(await errorCode(listEmployees(hr, { status: "bogus" }))).toBe(
      "VALIDATION",
    );
  });

  it("lists the history of changes to one employee only", async () => {
    const { userId } = await createEmployeeService(hr, newHire());
    await deactivateEmployee(hr, {
      employeeUserId: ctx.users.developer.id,
      expectedVersion: 1,
    });
    const res = await listEmployeeActivity(hr, { employeeUserId: userId });
    expect(res.rows.map((r) => r.action).sort()).toEqual([
      "employee.created",
      "employee.invitation_sent",
    ]);
    expect(res.rows[0].actorName).toBe(hr.name);
    expect(
      await errorCode(
        listEmployeeActivity(ctx.admin, { employeeUserId: userId }),
      ),
    ).toBe("FORBIDDEN");
  });
});
