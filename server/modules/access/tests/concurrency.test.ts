// Races between concurrent administrators.
import { and, eq, isNotNull, or } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { assignRole } from "@/server/modules/access/assignment-service";
import {
  archiveRole,
  createRole,
  setRoleActive,
  updateRole,
} from "@/server/modules/access/role-service";
import { employee, role } from "@/server/modules/access/schema";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createEmployee, roleIdByKey } from "@/test/fixtures";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

describe("concurrent changes", () => {
  it("archive racing an assignment never leaves an employee on an archived or inactive role", async () => {
    const dev = await roleIdByKey("developer");
    for (let i = 0; i < 15; i += 1) {
      const r = await createRole(ctx.admin, { name: `Race ${i}` });
      const target = await createEmployee("developer");
      const results = await Promise.all([
        errorCode(archiveRole(ctx.admin, { roleId: r.id, expectedVersion: 1 })),
        errorCode(
          assignRole(ctx.superAdmin, {
            employeeUserId: target.id,
            roleId: r.id,
            expectedCurrentRoleId: dev,
          }),
        ),
      ]);
      expect(results.filter((x) => x === "OK").length).toBe(1);
    }
    const bad = await db
      .select({ userId: employee.userId })
      .from(employee)
      .innerJoin(role, eq(role.id, employee.roleId))
      .where(or(isNotNull(role.archivedAt), eq(role.isActive, false)));
    expect(bad).toEqual([]);
  });

  it("deactivation racing an assignment never leaves an employee on an inactive role", async () => {
    const dev = await roleIdByKey("developer");
    for (let i = 0; i < 10; i += 1) {
      const r = await createRole(ctx.admin, { name: `Deact ${i}` });
      const target = await createEmployee("developer");
      await Promise.all([
        errorCode(
          setRoleActive(ctx.admin, {
            roleId: r.id,
            active: false,
            expectedVersion: 1,
          }),
        ),
        errorCode(
          assignRole(ctx.superAdmin, {
            employeeUserId: target.id,
            roleId: r.id,
            expectedCurrentRoleId: dev,
          }),
        ),
      ]);
    }
    const bad = await db
      .select()
      .from(employee)
      .innerJoin(
        role,
        and(eq(role.id, employee.roleId), eq(role.isActive, false)),
      );
    expect(bad).toEqual([]);
  });

  it("two editors saving the same version: exactly one wins", async () => {
    const r = await createRole(ctx.admin, { name: "Contested" });
    const results = await Promise.all(
      ["Contested A", "Contested B"].map((name) =>
        errorCode(
          updateRole(ctx.superAdmin, {
            roleId: r.id,
            expectedVersion: 1,
            name,
            grants: [],
          }),
        ),
      ),
    );
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
  });

  it("two creates with the same name: exactly one wins", async () => {
    const results = await Promise.all([
      errorCode(createRole(ctx.admin, { name: "Twin" })),
      errorCode(createRole(ctx.superAdmin, { name: "twin" })),
    ]);
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
  });

  it("two concurrent assignments of one employee: exactly one wins", async () => {
    const dev = await roleIdByKey("developer");
    const mgr = await roleIdByKey("manager");
    const adm = await roleIdByKey("admin");
    const results = await Promise.all([
      errorCode(
        assignRole(ctx.superAdmin, {
          employeeUserId: ctx.users.developer.id,
          roleId: mgr,
          expectedCurrentRoleId: dev,
        }),
      ),
      errorCode(
        assignRole(ctx.superAdmin, {
          employeeUserId: ctx.users.developer.id,
          roleId: adm,
          expectedCurrentRoleId: dev,
        }),
      ),
    ]);
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
  });
});
