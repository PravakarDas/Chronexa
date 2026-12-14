import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { can } from "@/server/core/authz/authorize";
import {
  assignRole,
  listAssignableRoles,
  listEmployees,
  listRoleMembers,
} from "@/server/modules/access/assignment-service";
import { archiveRole, createRole } from "@/server/modules/access/role-service";
import { employee } from "@/server/modules/access/schema";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let ids: Record<"superAdmin" | "admin" | "manager" | "developer", string>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  ids = {
    superAdmin: await roleIdByKey("super_admin"),
    admin: await roleIdByKey("admin"),
    manager: await roleIdByKey("manager"),
    developer: await roleIdByKey("developer"),
  };
});

const currentRole = async (userId: string) =>
  (
    await db
      .select({ roleId: employee.roleId })
      .from(employee)
      .where(eq(employee.userId, userId))
  )[0].roleId;

describe("assigning roles", () => {
  it("admin reassigns an employee; audited with before and after", async () => {
    const res = await assignRole(ctx.admin, {
      employeeUserId: ctx.users.developer.id,
      roleId: ids.manager,
      expectedCurrentRoleId: ids.developer,
    });
    expect(res).toEqual({ changed: true });
    expect(await currentRole(ctx.users.developer.id)).toBe(ids.manager);
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "employee.role_assigned"));
    expect(entry).toMatchObject({
      actorUserId: ctx.admin.userId,
      entityType: "employee",
      entityId: ctx.users.developer.id,
      before: { roleId: ids.developer, roleName: "Developer" },
      after: { roleId: ids.manager, roleName: "Manager" },
    });
  });

  it("the change applies on the employee's next request without re-login", async () => {
    expect(can(ctx.manager, "roles.view")).toBe(true);
    await assignRole(ctx.admin, {
      employeeUserId: ctx.users.manager.id,
      roleId: ids.developer,
      expectedCurrentRoleId: ids.manager,
    });
    expect(can(await actorOf(ctx.users.manager.id), "roles.view")).toBe(false);
  });

  it("assigning the current role is a no-op without audit", async () => {
    const res = await assignRole(ctx.admin, {
      employeeUserId: ctx.users.developer.id,
      roleId: ids.developer,
      expectedCurrentRoleId: ids.developer,
    });
    expect(res).toEqual({ changed: false });
    expect(
      Number(
        (
          await db
            .select({ n: count() })
            .from(auditLog)
            .where(eq(auditLog.action, "employee.role_assigned"))
        )[0].n,
      ),
    ).toBe(0);
  });

  it("nobody can change their own role", async () => {
    expect(
      await errorCode(
        assignRole(ctx.admin, {
          employeeUserId: ctx.users.admin.id,
          roleId: ids.manager,
          expectedCurrentRoleId: ids.admin,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("the protected account cannot be reassigned, even by Super Admin", async () => {
    for (const actor of [ctx.admin, ctx.superAdmin]) {
      expect(
        await errorCode(
          assignRole(actor, {
            employeeUserId: ctx.users.superAdmin.id,
            roleId: ids.admin,
            expectedCurrentRoleId: ids.superAdmin,
          }),
        ),
      ).toBe("FORBIDDEN");
    }
  });

  it("Super Admin cannot be assigned to anyone, even by Super Admin", async () => {
    for (const actor of [ctx.admin, ctx.superAdmin]) {
      expect(
        await errorCode(
          assignRole(actor, {
            employeeUserId: ctx.users.developer.id,
            roleId: ids.superAdmin,
            expectedCurrentRoleId: ids.developer,
          }),
        ),
      ).toBe("FORBIDDEN");
    }
  });

  it("inactive or archived roles cannot be assigned", async () => {
    const inactive = await createRoleWithGrants("off", [], { isActive: false });
    expect(
      await errorCode(
        assignRole(ctx.admin, {
          employeeUserId: ctx.users.developer.id,
          roleId: inactive.id,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("CONFLICT");
    const r = await createRole(ctx.admin, { name: "Archived one" });
    await archiveRole(ctx.admin, { roleId: r.id, expectedVersion: 1 });
    expect(
      await errorCode(
        assignRole(ctx.admin, {
          employeeUserId: ctx.users.developer.id,
          roleId: r.id,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("requires employees.assign_role", async () => {
    expect(
      await errorCode(
        assignRole(ctx.manager, {
          employeeUserId: ctx.users.developer.id,
          roleId: ids.manager,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("cannot assign a role wider than the actor's own (no promotion beyond yourself)", async () => {
    const lead = await createRoleWithGrants("lead", [
      ["employees.view", "all"],
      ["employees.assign_role", null],
      ["roles.view", null],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: lead.id });
    const leadActor = await actorOf(u.id);
    expect(
      await errorCode(
        assignRole(leadActor, {
          employeeUserId: ctx.users.developer.id,
          roleId: ids.admin,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("FORBIDDEN");
    // A narrower role is fine.
    const viewer = await createRoleWithGrants("viewer", [["roles.view", null]]);
    expect(
      await errorCode(
        assignRole(leadActor, {
          employeeUserId: ctx.users.developer.id,
          roleId: viewer.id,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("OK");
  });

  it("cannot change someone whose current role is wider than the actor's (no demoting above you)", async () => {
    const lead = await createRoleWithGrants("lead", [
      ["employees.view", "all"],
      ["employees.assign_role", null],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: lead.id });
    expect(
      await errorCode(
        assignRole(await actorOf(u.id), {
          employeeUserId: ctx.users.admin.id,
          roleId: ids.developer,
          expectedCurrentRoleId: ids.admin,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("rejects a stale expected role", async () => {
    expect(
      await errorCode(
        assignRole(ctx.admin, {
          employeeUserId: ctx.users.developer.id,
          roleId: ids.manager,
          expectedCurrentRoleId: ids.admin,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("an employee outside the actor's view scope is not found", async () => {
    const own = await createRoleWithGrants("own_only", [
      ["employees.view", "own"],
      ["employees.assign_role", null],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: own.id });
    expect(
      await errorCode(
        assignRole(await actorOf(u.id), {
          employeeUserId: ctx.users.developer.id,
          roleId: ids.developer,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("unknown employee → NOT_FOUND", async () => {
    expect(
      await errorCode(
        assignRole(ctx.admin, {
          employeeUserId: "00000000-0000-0000-0000-000000000000",
          roleId: ids.manager,
          expectedCurrentRoleId: ids.developer,
        }),
      ),
    ).toBe("NOT_FOUND");
  });
});

describe("listing employees", () => {
  it("scope all lists everyone, protected account first", async () => {
    const { rows, total } = await listEmployees(ctx.admin);
    expect(total).toBe(4);
    expect(rows[0]).toMatchObject({
      userId: ctx.users.superAdmin.id,
      isProtected: true,
      roleIsProtected: true,
    });
  });

  it("scope own lists only the actor", async () => {
    const own = await createRoleWithGrants("own_only", [
      ["employees.view", "own"],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: own.id });
    const { rows, total } = await listEmployees(await actorOf(u.id));
    expect(total).toBe(1);
    expect(rows.map((r) => r.userId)).toEqual([u.id]);
  });

  it("requires employees.view; search and role filters work", async () => {
    expect(await errorCode(listEmployees(ctx.developer))).toBe("FORBIDDEN");
    expect(
      (await listEmployees(ctx.admin, { search: "manager" })).rows,
    ).toHaveLength(1);
    expect(
      (await listRoleMembers(ctx.admin, ids.developer)).rows.map(
        (r) => r.userId,
      ),
    ).toEqual([ctx.users.developer.id]);
  });

  it("paginates", async () => {
    for (let i = 0; i < 55; i += 1) await createEmployee("developer");
    const p1 = await listEmployees(ctx.admin, { page: 1 });
    const p2 = await listEmployees(ctx.admin, { page: 2 });
    expect(p1.rows).toHaveLength(50);
    expect(p2.rows).toHaveLength(9);
    expect(p1.total).toBe(59);
  });
});

describe("assignable roles", () => {
  it("excludes Super Admin, inactive, archived and wider roles", async () => {
    await createRoleWithGrants("off", [], { isActive: false });
    const names = (await listAssignableRoles(ctx.admin)).map((r) => r.name);
    expect(names).toEqual(["Admin", "Developer", "Manager"]);
    const lead = await createRoleWithGrants("lead", [
      ["employees.view", "all"],
      ["employees.assign_role", null],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: lead.id });
    expect(
      (await listAssignableRoles(await actorOf(u.id))).map((r) => r.name),
    ).toEqual(["Developer", "Role lead"]);
  });
});
