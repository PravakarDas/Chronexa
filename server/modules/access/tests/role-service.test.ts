import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { can } from "@/server/core/authz/authorize";
import { employee, role, rolePermission } from "@/server/modules/access/schema";
import {
  archiveRole,
  createRole,
  duplicateRole,
  getRole,
  listRoles,
  restoreRole,
  setRoleActive,
  updateRole,
} from "@/server/modules/access/role-service";
import { listAssignableRoles } from "@/server/modules/access/assignment-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createRoleWithGrants, createUser, roleIdByKey } from "@/test/fixtures";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const auditCount = async (action?: string) =>
  Number(
    (
      await db
        .select({ n: count() })
        .from(auditLog)
        .where(action ? eq(auditLog.action, action) : undefined)
    )[0].n,
  );

/** A custom role with exactly these grants, held by a new employee. */
async function employeeWith(
  key: string,
  grants: [string, "own" | "assigned" | "all" | null][],
) {
  const r = await createRoleWithGrants(key, grants);
  const u = await createUser(key);
  await db.insert(employee).values({ userId: u.id, roleId: r.id });
  return { role: r, actor: await actorOf(u.id) };
}

describe("listing and reading roles", () => {
  it("requires roles.view", async () => {
    expect(await errorCode(listRoles(ctx.developer))).toBe("FORBIDDEN");
    const roles = await listRoles(ctx.manager);
    expect(roles.map((r) => r.key)).toEqual([
      "super_admin",
      "admin",
      "developer",
      "manager",
    ]);
    expect(roles.find((r) => r.key === "admin")!.memberCount).toBe(1);
  });

  it("filters by status and search", async () => {
    await createRoleWithGrants("old", [], { isActive: false });
    expect(
      (await listRoles(ctx.admin, { status: "inactive" })).map((r) => r.key),
    ).toEqual(["old"]);
    expect(
      (await listRoles(ctx.admin, { search: "manag" })).map((r) => r.key),
    ).toEqual(["manager"]);
    expect((await listRoles(ctx.admin, { search: "%" })).length).toBe(0);
  });

  it("reports obsolete stored keys, which grant nothing", async () => {
    const { role: r, actor } = await employeeWith("legacy", [
      ["roles.view", null],
    ]);
    await db
      .insert(rolePermission)
      .values({ roleId: r.id, permissionKey: "removed_module.view" });
    const detail = await getRole(ctx.admin, r.id);
    expect(detail.obsoleteKeys).toEqual(["removed_module.view"]);
    expect(detail.grants).toEqual({ "roles.view": null });
    expect(can(actor, "removed_module.view")).toBe(false);
  });

  it("unknown role → NOT_FOUND; malformed id → VALIDATION", async () => {
    expect(
      await errorCode(
        getRole(ctx.admin, "00000000-0000-0000-0000-000000000000"),
      ),
    ).toBe("NOT_FOUND");
    expect(await errorCode(getRole(ctx.admin, "nope"))).toBe("VALIDATION");
  });
});

describe("creating roles", () => {
  it("admin creates a custom role within their own permissions, audited", async () => {
    const before = await auditCount();
    const created = await createRole(ctx.admin, {
      name: "QA Lead",
      description: "Quality",
      grants: [
        { key: "roles.view", scope: null },
        { key: "audit.view", scope: "own" },
      ],
    });
    expect(created.key).toBe("qa_lead");
    const detail = await getRole(ctx.admin, created.id);
    expect(detail.grants).toEqual({ "audit.view": "own", "roles.view": null });
    expect(await auditCount()).toBe(before + 1);
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "role.created"));
    expect(entry).toMatchObject({
      actorUserId: ctx.admin.userId,
      entityId: created.id,
    });
    expect(entry.after).toMatchObject({
      name: "QA Lead",
      grants: { "audit.view": "own", "roles.view": null },
    });
    expect(entry.context).toMatchObject({ via: "test", ip: "127.0.0.1" });
  });

  it("an empty role is allowed and grants nothing", async () => {
    const created = await createRole(ctx.admin, {
      name: "Contractor",
      grants: [],
    });
    expect((await getRole(ctx.admin, created.id)).grants).toEqual({});
  });

  it("requires roles.create", async () => {
    expect(await errorCode(createRole(ctx.manager, { name: "X role" }))).toBe(
      "FORBIDDEN",
    );
    expect(await errorCode(createRole(ctx.developer, { name: "X role" }))).toBe(
      "FORBIDDEN",
    );
  });

  it("names are unique ignoring case, including archived roles", async () => {
    expect(await errorCode(createRole(ctx.admin, { name: "MANAGER" }))).toBe(
      "CONFLICT",
    );
    const r = await createRole(ctx.admin, { name: "Temp" });
    await archiveRole(ctx.admin, { roleId: r.id, expectedVersion: 1 });
    expect(await errorCode(createRole(ctx.admin, { name: "temp" }))).toBe(
      "CONFLICT",
    );
  });

  it("generates unique keys", async () => {
    const a = await createRole(ctx.admin, { name: "Ops-Team" });
    await db.update(role).set({ name: "Renamed" }).where(eq(role.id, a.id));
    const b = await createRole(ctx.admin, { name: "Ops Team" });
    expect([a.key, b.key]).toEqual(["ops_team", "ops_team_2"]);
  });

  it.each([
    ["an unregistered key", [{ key: "ghost.view", scope: null }]],
    ["a scope on an unscoped action", [{ key: "roles.view", scope: "all" }]],
    ["a scoped action without scope", [{ key: "audit.view", scope: null }]],
    [
      "a scope the action does not support",
      [{ key: "employees.view", scope: "assigned" }],
    ],
    ["a missing prerequisite", [{ key: "roles.create", scope: null }]],
    [
      "a prerequisite narrower than the action",
      [
        { key: "audit.view", scope: "own" },
        { key: "audit.export", scope: "all" },
      ],
    ],
    [
      "duplicate keys",
      [
        { key: "roles.view", scope: null },
        { key: "roles.view", scope: null },
      ],
    ],
  ])("rejects %s", async (_name, grants) => {
    expect(
      await errorCode(createRole(ctx.superAdmin, { name: "Bad role", grants })),
    ).toBe("VALIDATION");
  });

  it.each([
    ["blank", "  "],
    ["too short", "a"],
    ["control characters", "Ops\u0000Team"],
    ["markup", "<script>"],
  ])("rejects a %s name", async (_n, name) => {
    expect(await errorCode(createRole(ctx.admin, { name }))).toBe("VALIDATION");
  });

  it("cannot grant permissions the actor does not hold", async () => {
    // Admin does not hold settings.*.
    expect(
      await errorCode(
        createRole(ctx.admin, {
          name: "Sneaky",
          grants: [{ key: "settings.view", scope: null }],
        }),
      ),
    ).toBe("FORBIDDEN");
    const { actor } = await employeeWith("creator", [
      ["roles.view", null],
      ["roles.create", null],
      ["audit.view", "own"],
    ]);
    expect(
      await errorCode(
        createRole(actor, {
          name: "Wider",
          grants: [{ key: "audit.view", scope: "all" }],
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        createRole(actor, {
          name: "Same",
          grants: [{ key: "audit.view", scope: "own" }],
        }),
      ),
    ).toBe("OK");
  });

  it("Super Admin can grant anything registered", async () => {
    const r = await createRole(ctx.superAdmin, {
      name: "Settings admin",
      grants: [
        { key: "settings.view", scope: null },
        { key: "settings.manage", scope: null },
      ],
    });
    expect(
      Object.keys((await getRole(ctx.superAdmin, r.id)).grants),
    ).toHaveLength(2);
  });

  it("a failed create writes no audit entry", async () => {
    const before = await auditCount();
    await errorCode(createRole(ctx.admin, { name: "Manager" }));
    expect(await auditCount()).toBe(before);
  });
});

describe("editing roles", () => {
  it("updates grants and details with separate audit entries and a new version", async () => {
    const r = await createRole(ctx.admin, {
      name: "Support",
      grants: [{ key: "roles.view", scope: null }],
    });
    const res = await updateRole(ctx.admin, {
      roleId: r.id,
      expectedVersion: 1,
      name: "Support Team",
      description: "Helps",
      grants: [
        { key: "roles.view", scope: null },
        { key: "employees.view", scope: "own" },
      ],
    });
    expect(res.version).toBe(2);
    const [perm] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "role.permissions_changed"));
    expect(perm.after).toMatchObject({
      diff: { added: [{ key: "employees.view", scope: "own" }], removed: [] },
    });
    const [det] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "role.updated"));
    expect(det.before).toEqual({ name: "Support", description: null });
  });

  it("a no-op save changes nothing and writes no audit", async () => {
    const r = await createRole(ctx.admin, { name: "Static", grants: [] });
    const before = await auditCount();
    expect(
      await updateRole(ctx.admin, {
        roleId: r.id,
        expectedVersion: 1,
        name: "Static",
        grants: [],
      }),
    ).toEqual({
      version: 1,
    });
    expect(await auditCount()).toBe(before);
  });

  it("rejects a stale version", async () => {
    const r = await createRole(ctx.admin, { name: "Versioned" });
    await updateRole(ctx.admin, {
      roleId: r.id,
      expectedVersion: 1,
      name: "Versioned 2",
      grants: [],
    });
    expect(
      await errorCode(
        updateRole(ctx.admin, {
          roleId: r.id,
          expectedVersion: 1,
          name: "Versioned 3",
          grants: [],
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("nobody can edit their own role", async () => {
    const adminRole = await roleIdByKey("admin");
    expect(
      await errorCode(
        updateRole(ctx.admin, {
          roleId: adminRole,
          expectedVersion: 1,
          name: "Admin",
          grants: [],
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("nobody can modify the Super Admin role", async () => {
    const sa = await roleIdByKey("super_admin");
    for (const actor of [ctx.admin, ctx.superAdmin]) {
      expect(
        await errorCode(
          updateRole(actor, {
            roleId: sa,
            expectedVersion: 1,
            name: "Changed",
            grants: [],
          }),
        ),
      ).toBe("FORBIDDEN");
      expect(
        await errorCode(
          setRoleActive(actor, {
            roleId: sa,
            active: false,
            expectedVersion: 1,
          }),
        ),
      ).toBe("FORBIDDEN");
      expect(
        await errorCode(archiveRole(actor, { roleId: sa, expectedVersion: 1 })),
      ).toBe("FORBIDDEN");
      expect(
        await errorCode(
          duplicateRole(actor, { sourceRoleId: sa, name: "Copy" }),
        ),
      ).toBe("FORBIDDEN");
    }
  });

  it("cannot edit a role that has permissions the actor lacks", async () => {
    const { actor } = await employeeWith("lead", [
      ["roles.view", null],
      ["roles.edit", null],
    ]);
    const adminRole = await roleIdByKey("admin");
    expect(
      await errorCode(
        updateRole(actor, {
          roleId: adminRole,
          expectedVersion: 1,
          name: "Admin",
          grants: [],
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("cannot widen a grant beyond what the actor holds", async () => {
    const { actor } = await employeeWith("lead", [
      ["roles.view", null],
      ["roles.edit", null],
      ["audit.view", "own"],
    ]);
    const r = await createRoleWithGrants("target", [["audit.view", "own"]]);
    expect(
      await errorCode(
        updateRole(actor, {
          roleId: r.id,
          expectedVersion: 1,
          name: "Target",
          grants: [{ key: "audit.view", scope: "all" }],
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("Super Admin can customise the preset roles", async () => {
    const adminRole = await roleIdByKey("admin");
    const detail = await getRole(ctx.superAdmin, adminRole);
    const grants = Object.entries(detail.grants).map(([key, scope]) => ({
      key,
      scope,
    }));
    await updateRole(ctx.superAdmin, {
      roleId: adminRole,
      expectedVersion: 1,
      name: "Admin",
      grants: [...grants, { key: "settings.view", scope: null }],
    });
    expect(can(await actorOf(ctx.users.admin.id), "settings.view")).toBe(true);
  });

  it("field edit replaces read (edit includes read)", async () => {
    // Uses the real registry: no app module has fields yet, so this checks
    // the rejection path; normalisation is covered with the test registry.
    expect(
      await errorCode(
        createRole(ctx.superAdmin, {
          name: "Fields",
          grants: [{ key: "roles.fields.x.read", scope: null }],
        }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("activating, deactivating, archiving and restoring", () => {
  it("cannot deactivate or archive a role that has employees", async () => {
    const dev = await roleIdByKey("developer");
    expect(
      await errorCode(
        setRoleActive(ctx.admin, {
          roleId: dev,
          active: false,
          expectedVersion: 1,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        archiveRole(ctx.admin, { roleId: dev, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
  });

  it("deactivates and reactivates an empty role, audited", async () => {
    const r = await createRole(ctx.admin, { name: "Seasonal" });
    expect(
      (
        await setRoleActive(ctx.admin, {
          roleId: r.id,
          active: false,
          expectedVersion: 1,
        })
      ).version,
    ).toBe(2);
    expect(await listAssignableRoles(ctx.admin)).not.toContainEqual(
      expect.objectContaining({ id: r.id }),
    );
    await setRoleActive(ctx.admin, {
      roleId: r.id,
      active: true,
      expectedVersion: 2,
    });
    expect(await auditCount("role.deactivated")).toBe(1);
    expect(await auditCount("role.activated")).toBe(1);
  });

  it("archives (soft delete) and restores; the record is never removed", async () => {
    const r = await createRole(ctx.admin, {
      name: "Old team",
      grants: [{ key: "roles.view", scope: null }],
    });
    await archiveRole(ctx.admin, { roleId: r.id, expectedVersion: 1 });
    const [row] = await db.select().from(role).where(eq(role.id, r.id));
    expect(row.archivedAt).not.toBeNull();
    expect(row.isActive).toBe(false);
    expect(row.archivedBy).toBe(ctx.admin.userId);
    expect(
      await db
        .select()
        .from(rolePermission)
        .where(eq(rolePermission.roleId, r.id)),
    ).toHaveLength(1);
    expect(
      await errorCode(
        setRoleActive(ctx.admin, {
          roleId: r.id,
          active: true,
          expectedVersion: 2,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateRole(ctx.admin, {
          roleId: r.id,
          expectedVersion: 2,
          name: "Old team",
          grants: [],
        }),
      ),
    ).toBe("CONFLICT");

    await restoreRole(ctx.admin, { roleId: r.id, expectedVersion: 2 });
    const [restored] = await db.select().from(role).where(eq(role.id, r.id));
    expect(restored.archivedAt).toBeNull();
    expect(restored.isActive).toBe(false);
    expect(await auditCount("role.archived")).toBe(1);
    expect(await auditCount("role.restored")).toBe(1);
  });

  it("archive and restore require roles.archive", async () => {
    const r = await createRole(ctx.admin, { name: "Gone" });
    expect(
      await errorCode(
        archiveRole(ctx.manager, { roleId: r.id, expectedVersion: 1 }),
      ),
    ).toBe("FORBIDDEN");
    const { actor } = await employeeWith("editor_only", [
      ["roles.view", null],
      ["roles.edit", null],
    ]);
    expect(
      await errorCode(archiveRole(actor, { roleId: r.id, expectedVersion: 1 })),
    ).toBe("FORBIDDEN");
  });
});

describe("duplicating roles", () => {
  it("copies grants under a new name", async () => {
    const managerRole = await roleIdByKey("manager");
    const copy = await duplicateRole(ctx.admin, {
      sourceRoleId: managerRole,
      name: "Manager (night)",
    });
    expect((await getRole(ctx.admin, copy.id)).grants).toEqual(
      (await getRole(ctx.admin, managerRole)).grants,
    );
    expect(await auditCount("role.duplicated")).toBe(1);
  });

  it("cannot duplicate a role with permissions the actor lacks", async () => {
    const { actor } = await employeeWith("creator", [
      ["roles.view", null],
      ["roles.create", null],
    ]);
    expect(
      await errorCode(
        duplicateRole(actor, {
          sourceRoleId: await roleIdByKey("admin"),
          name: "My admin",
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});
