import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { loadActor } from "@/server/core/authz/actor";
import { authorize, can } from "@/server/core/authz/authorize";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import {
  employee,
  moduleSetting,
  rolePermission,
} from "@/server/modules/access/schema";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";
import { testRegistry } from "@/test/test-registry";

const ctx = { via: "test" } as const;

beforeEach(resetDatabase);

describe("loadActor", () => {
  it("returns null for an unknown user", async () => {
    expect(
      await loadActor(db, "00000000-0000-0000-0000-000000000000", ctx),
    ).toBeNull();
  });

  it("a signed-in user with no employee record has no access", async () => {
    const u = await createUser();
    const a = await loadActor(db, u.id, ctx);
    expect(a).toMatchObject({
      hasAccess: false,
      isSuperAdmin: false,
      employee: null,
      role: null,
    });
    expect(a!.grants.size).toBe(0);
    expect(can(a, "roles.view")).toBe(false);
  });

  it("an inactive employee has no access", async () => {
    const u = await createEmployee("admin", { status: "inactive" });
    const a = await loadActor(db, u.id, ctx);
    expect(a!.hasAccess).toBe(false);
    expect(can(a, "roles.view")).toBe(false);
  });

  it("the protected account is Super Admin", async () => {
    const u = await createUser();
    await bootstrapProtectedAdmin(db, u.email);
    const a = await loadActor(db, u.id, ctx);
    expect(a).toMatchObject({ hasAccess: true, isSuperAdmin: true });
    expect(authorize(a, "audit.view").scope).toBe("all");
    expect(can(a, "settings.manage")).toBe(true);
  });

  it("loads the preset grants", async () => {
    const admin = await loadActor(db, (await createEmployee("admin")).id, ctx);
    expect(admin!.isSuperAdmin).toBe(false);
    expect(authorize(admin, "audit.view").scope).toBe("all");
    expect(can(admin, "roles.archive")).toBe(true);
    expect(can(admin, "settings.view")).toBe(false);

    const manager = await loadActor(
      db,
      (await createEmployee("manager")).id,
      ctx,
    );
    expect(authorize(manager, "audit.view").scope).toBe("own");
    expect(can(manager, "roles.view")).toBe(true);
    expect(can(manager, "roles.create")).toBe(false);
    expect(can(manager, "employees.assign_role")).toBe(false);

    const dev = await loadActor(
      db,
      (await createEmployee("developer")).id,
      ctx,
    );
    for (const key of testRegistry.allKeys())
      expect(can(dev, key, testRegistry)).toBe(false);
  });

  it("module settings disable optional modules for everyone", async () => {
    const u = await createUser();
    await bootstrapProtectedAdmin(db, u.email);
    await db
      .insert(moduleSetting)
      .values({ moduleKey: "clients", enabled: false });
    const a = await loadActor(db, u.id, ctx, testRegistry);
    expect(can(a, "things.view", testRegistry)).toBe(false);
  });

  it("a module setting cannot disable a core module", async () => {
    const u = await createEmployee("admin");
    await db
      .insert(moduleSetting)
      .values({ moduleKey: "roles", enabled: false });
    expect(can(await loadActor(db, u.id, ctx), "roles.view")).toBe(true);
  });

  it("grants for new modules are not given to existing roles", async () => {
    const a = await loadActor(
      db,
      (await createEmployee("admin")).id,
      ctx,
      testRegistry,
    );
    expect(can(a, "things.view", testRegistry)).toBe(false);
    expect(can(a, "clients.view", testRegistry)).toBe(false);
  });

  it("permission changes apply on the next load without re-login", async () => {
    const r = await createRoleWithGrants("viewer", [["roles.view", null]]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: r.id });

    expect(can(await loadActor(db, u.id, ctx), "roles.view")).toBe(true);
    await db.delete(rolePermission).where(eq(rolePermission.roleId, r.id));
    expect(can(await loadActor(db, u.id, ctx), "roles.view")).toBe(false);

    await db
      .insert(rolePermission)
      .values({ roleId: r.id, permissionKey: "roles.view" });
    expect(can(await loadActor(db, u.id, ctx), "roles.view")).toBe(true);
    await db
      .update(employee)
      .set({ roleId: await roleIdByKey("developer") })
      .where(eq(employee.userId, u.id));
    expect(can(await loadActor(db, u.id, ctx), "roles.view")).toBe(false);
  });
});
