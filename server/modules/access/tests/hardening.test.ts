// Security hardening: escalation checks against current access, disabled
// modules, member-count visibility, and keeping unregistered grants.
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { lockActor } from "@/server/core/authz/actor";
import { AppError } from "@/server/core/authz/errors";
import { grantableKeys } from "@/server/core/authz/escalation";
import { assignRole } from "@/server/modules/access/assignment-service";
import {
  createRole,
  duplicateRole,
  getRole,
  listRoles,
  setRoleActive,
  updateRole,
} from "@/server/modules/access/role-service";
import {
  employee,
  moduleSetting,
  rolePermission,
} from "@/server/modules/access/schema";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
  roleIdByKey,
} from "@/test/fixtures";
import { waitUntilBlocked } from "@/test/locks";
import { testRegistry } from "@/test/test-registry";

type G = [string, "own" | "assigned" | "all" | null];

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

async function employeeWith(key: string, grants: G[]) {
  const r = await createRoleWithGrants(key, grants);
  const u = await createUser(key);
  await db.insert(employee).values({ userId: u.id, roleId: r.id });
  return { role: r, user: u, actor: await actorOf(u.id) };
}

async function storedKeys(roleId: string) {
  const rows = await db
    .select({ key: rolePermission.permissionKey, scope: rolePermission.scope })
    .from(rolePermission)
    .where(eq(rolePermission.roleId, roleId));
  return Object.fromEntries(rows.map((r) => [r.key, r.scope]));
}

async function messageOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.message;
    throw e;
  }
  return "OK";
}

describe("unregistered module permissions are kept when a role is saved", () => {
  it("editing details and registered grants keeps the unregistered rows untouched", async () => {
    const r = await createRoleWithGrants("legacy", [["roles.view", null]]);
    await db.insert(rolePermission).values([
      { roleId: r.id, permissionKey: "removed_module.view", scope: "all" },
      { roleId: r.id, permissionKey: "removed_module.edit", scope: null },
    ]);

    await updateRole(ctx.admin, {
      roleId: r.id,
      expectedVersion: 1,
      name: "Legacy renamed",
      grants: [
        { key: "roles.view", scope: null },
        { key: "employees.view", scope: "all" },
      ],
    });
    expect(await storedKeys(r.id)).toEqual({
      "roles.view": null,
      "employees.view": "all",
      "removed_module.view": "all",
      "removed_module.edit": null,
    });

    // Removing every registered grant still keeps them.
    await updateRole(ctx.admin, {
      roleId: r.id,
      expectedVersion: 2,
      name: "Legacy renamed",
      grants: [],
    });
    expect(await storedKeys(r.id)).toEqual({
      "removed_module.view": "all",
      "removed_module.edit": null,
    });

    const detail = await getRole(ctx.admin, r.id);
    expect(detail.obsoleteKeys).toEqual([
      "removed_module.edit",
      "removed_module.view",
    ]);
    expect(detail.grants).toEqual({});
  });

  it("duplicating copies only registered grants", async () => {
    const r = await createRoleWithGrants("legacy2", [["roles.view", null]]);
    await db
      .insert(rolePermission)
      .values({ roleId: r.id, permissionKey: "removed_module.view" });
    const copy = await duplicateRole(ctx.admin, {
      sourceRoleId: r.id,
      name: "Legacy copy",
    });
    expect(await storedKeys(copy.id)).toEqual({ "roles.view": null });
  });
});

describe("member counts", () => {
  it("are hidden from viewers without employees.view at the All scope", async () => {
    const own = await employeeWith("viewer_own", [
      ["roles.view", null],
      ["employees.view", "own"],
    ]);
    const none = await employeeWith("viewer_none", [["roles.view", null]]);
    for (const actor of [own.actor, none.actor]) {
      const roles = await listRoles(actor);
      expect(roles.length).toBeGreaterThan(0);
      expect(roles.every((r) => r.memberCount === null)).toBe(true);
      expect(
        (await getRole(actor, await roleIdByKey("developer"))).memberCount,
      ).toBeNull();
    }
  });

  it("are shown to viewers with employees.view at the All scope", async () => {
    expect(
      (await listRoles(ctx.manager)).find((r) => r.key === "developer")!
        .memberCount,
    ).toBe(1);
    expect(
      (await getRole(ctx.admin, await roleIdByKey("developer"))).memberCount,
    ).toBe(1);
  });

  it("are not revealed by the deactivate/archive error either", async () => {
    const editor = await employeeWith("editor_own", [
      ["roles.view", null],
      ["roles.edit", null],
      ["employees.view", "own"],
    ]);
    const dev = await roleIdByKey("developer");
    await createEmployee("developer");
    const msg = await messageOf(
      setRoleActive(editor.actor, {
        roleId: dev,
        active: false,
        expectedVersion: 1,
      }),
    );
    expect(msg).toMatch(/Employees still have this role/);
    expect(msg).not.toMatch(/\d/);
    const adminMsg = await messageOf(
      setRoleActive(ctx.admin, {
        roleId: dev,
        active: false,
        expectedVersion: 1,
      }),
    );
    expect(adminMsg).toMatch(/^2 employees have this role/);
  });
});

describe("escalation checks use the actor's access at save time", () => {
  it("a permission revoked after the request loaded the actor is enforced", async () => {
    const e = await employeeWith("editor", [
      ["roles.view", null],
      ["roles.edit", null],
    ]);
    const target = await createRoleWithGrants("target", [["roles.view", null]]);
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, e.role.id),
          eq(rolePermission.permissionKey, "roles.edit"),
        ),
      );

    // e.actor still lists roles.edit; the service must not trust it.
    expect(e.actor.grants.has("roles.edit")).toBe(true);
    expect(
      await errorCode(
        updateRole(e.actor, {
          roleId: target.id,
          expectedVersion: 1,
          name: "Changed",
          grants: [],
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("a scope narrowed after the request loaded the actor cannot be granted", async () => {
    const e = await employeeWith("creator", [
      ["roles.view", null],
      ["roles.create", null],
      ["audit.view", "all"],
    ]);
    await db
      .update(rolePermission)
      .set({ scope: "own" })
      .where(
        and(
          eq(rolePermission.roleId, e.role.id),
          eq(rolePermission.permissionKey, "audit.view"),
        ),
      );

    expect(
      await errorCode(
        createRole(e.actor, {
          name: "Wide audit",
          grants: [{ key: "audit.view", scope: "all" }],
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        createRole(e.actor, {
          name: "Own audit",
          grants: [{ key: "audit.view", scope: "own" }],
        }),
      ),
    ).toBe("OK");
  });

  it("an assigner whose permission was revoked cannot assign", async () => {
    const e = await employeeWith("assigner", [
      ["employees.view", "all"],
      ["employees.assign_role", null],
    ]);
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, e.role.id),
          eq(rolePermission.permissionKey, "employees.assign_role"),
        ),
      );
    // Both roles have no grants, so revocation is the only reason to refuse.
    const blank = await createRoleWithGrants("blank", []);
    const target = await createEmployee("developer");
    const input = {
      employeeUserId: target.id,
      roleId: blank.id,
      expectedCurrentRoleId: await roleIdByKey("developer"),
    };
    expect(await errorCode(assignRole(e.actor, input))).toBe("FORBIDDEN");
    // Control: with the permission restored, the same call succeeds.
    await db
      .insert(rolePermission)
      .values({ roleId: e.role.id, permissionKey: "employees.assign_role" });
    expect(await errorCode(assignRole(e.actor, input))).toBe("OK");
  });

  it("an actor deactivated after loading has no access", async () => {
    await db
      .update(employee)
      .set({ status: "inactive", deactivatedAt: new Date() })
      .where(eq(employee.userId, ctx.users.admin.id));
    expect(await errorCode(createRole(ctx.admin, { name: "Late" }))).toBe(
      "NO_ACCESS",
    );
  });

  it("the actor's role row stays locked until the save commits", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const tx = db.transaction(async (t) => {
      await lockActor(t, ctx.admin);
      locked();
      await gate;
    });
    await isLocked;

    const client = await pool.connect();
    try {
      const { rows } = await client.query<{ pid: number }>(
        "select pg_backend_pid() as pid",
      );
      const update = client.query(
        "update role set description = 'changed' where key = 'admin'",
      );
      await waitUntilBlocked(rows[0].pid);
      release();
      await tx;
      await update;
    } finally {
      client.release();
    }
  });
});

describe("disabled modules", () => {
  beforeEach(async () => {
    // Replace the default setup with one whose actors use the test registry.
    await resetDatabase();
    ctx = await setupAccess(testRegistry);
  });

  const disableThings = () =>
    db.insert(moduleSetting).values({ moduleKey: "things", enabled: false });

  it("their permissions cannot be newly granted, even by Super Admin with a stale actor", async () => {
    const sa = await actorOf(ctx.users.superAdmin.id, testRegistry);
    expect(sa.enabledModules.has("things")).toBe(true);
    await disableThings();
    expect(
      await errorCode(
        createRole(
          sa,
          {
            name: "Things viewer",
            grants: [{ key: "things.view", scope: "all" }],
          },
          testRegistry,
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  it("existing grants are kept on save, but cannot be added to or widened", async () => {
    const r = await createRoleWithGrants("things_role", [
      ["things.view", "own"],
    ]);
    await disableThings();
    const sa = await actorOf(ctx.users.superAdmin.id, testRegistry);

    expect(
      await errorCode(
        updateRole(
          sa,
          {
            roleId: r.id,
            expectedVersion: 1,
            name: "Renamed",
            grants: [{ key: "things.view", scope: "own" }],
          },
          testRegistry,
        ),
      ),
    ).toBe("OK");
    expect(await storedKeys(r.id)).toEqual({ "things.view": "own" });

    expect(
      await errorCode(
        updateRole(
          sa,
          {
            roleId: r.id,
            expectedVersion: 2,
            name: "Renamed",
            grants: [{ key: "things.view", scope: "all" }],
          },
          testRegistry,
        ),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        updateRole(
          sa,
          {
            roleId: r.id,
            expectedVersion: 2,
            name: "Renamed",
            grants: [
              { key: "things.view", scope: "own" },
              { key: "things.edit", scope: "own" },
            ],
          },
          testRegistry,
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  it("are not offered in the role editor", async () => {
    await disableThings();
    const sa = await actorOf(ctx.users.superAdmin.id, testRegistry);
    const g = grantableKeys(sa, testRegistry);
    expect(g["things.view"]).toBeUndefined();
    expect(g["roles.view"]).toBe(true);
  });
});
