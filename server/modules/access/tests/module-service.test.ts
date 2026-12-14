import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { can } from "@/server/core/authz/authorize";
import {
  listModules,
  setModuleEnabled,
} from "@/server/modules/access/module-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { testRegistry } from "@/test/test-registry";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess(testRegistry);
});

describe("module switches", () => {
  it("lists modules with core flags and dependents", async () => {
    const rows = await listModules(ctx.admin, testRegistry);
    expect(rows.find((m) => m.key === "roles")).toMatchObject({
      core: true,
      effectiveEnabled: true,
    });
    expect(rows.find((m) => m.key === "clients")!.dependents).toEqual([
      "things",
    ]);
  });

  it("requires modules.view / modules.manage", async () => {
    expect(await errorCode(listModules(ctx.developer, testRegistry))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(
        setModuleEnabled(
          ctx.manager,
          { moduleKey: "clients", enabled: false },
          testRegistry,
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  it.each(["roles", "employees", "modules", "audit", "settings"])(
    "core module %s cannot be disabled",
    async (key) => {
      expect(
        await errorCode(
          setModuleEnabled(
            ctx.superAdmin,
            { moduleKey: key, enabled: false },
            testRegistry,
          ),
        ),
      ).toBe("FORBIDDEN");
    },
  );

  it("disabling a module disables its dependents for everyone, including Super Admin", async () => {
    const res = await setModuleEnabled(
      ctx.admin,
      { moduleKey: "clients", enabled: false },
      testRegistry,
    );
    expect(res.affected.sort()).toEqual(["clients", "things"]);
    const sa = await actorOf(ctx.users.superAdmin.id, testRegistry);
    expect(can(sa, "things.view", testRegistry)).toBe(false);
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "module.disabled"));
    expect(entry).toMatchObject({
      entityType: "module",
      entityId: "clients",
      before: { enabled: true },
    });

    await setModuleEnabled(
      ctx.admin,
      { moduleKey: "clients", enabled: true },
      testRegistry,
    );
    expect(
      can(
        await actorOf(ctx.users.superAdmin.id, testRegistry),
        "things.view",
        testRegistry,
      ),
    ).toBe(true);
  });

  it("unknown module → NOT_FOUND", async () => {
    expect(
      await errorCode(
        setModuleEnabled(
          ctx.admin,
          { moduleKey: "ghost", enabled: false },
          testRegistry,
        ),
      ),
    ).toBe("NOT_FOUND");
  });
});
