// Server Actions: thin adapters that must not bypass service authorization.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/core/authz/current-actor", () => ({ getActor: vi.fn() }));

import { db } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import { getActor } from "@/server/core/authz/current-actor";
import {
  assignRoleAction,
  createRoleAction,
  setModuleEnabledAction,
} from "@/server/modules/access/actions";
import { role } from "@/server/modules/access/schema";
import { exportAuditCsvAction } from "@/server/modules/audit/actions";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { roleIdByKey } from "@/test/fixtures";

const mockedGetActor = vi.mocked(getActor);
let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  mockedGetActor.mockReset();
});

const as = (a: Actor | null) => mockedGetActor.mockResolvedValue(a);

describe("server actions", () => {
  it("unauthenticated → UNAUTHENTICATED and no change", async () => {
    as(null);
    expect(await createRoleAction({ name: "Nope" })).toMatchObject({
      ok: false,
      code: "UNAUTHENTICATED",
    });
    expect(
      await db.select().from(role).where(eq(role.name, "Nope")),
    ).toHaveLength(0);
  });

  it("without permission → FORBIDDEN and no change", async () => {
    as(ctx.developer);
    expect(await createRoleAction({ name: "Nope" })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(
      await db.select().from(role).where(eq(role.name, "Nope")),
    ).toHaveLength(0);
    expect(
      await assignRoleAction({
        employeeUserId: ctx.users.manager.id,
        roleId: await roleIdByKey("developer"),
        expectedCurrentRoleId: await roleIdByKey("manager"),
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(
      await setModuleEnabledAction({ moduleKey: "audit", enabled: false }),
    ).toMatchObject({ ok: false });
    expect(await exportAuditCsvAction({})).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
  });

  it("with permission → ok", async () => {
    as(ctx.admin);
    const res = await createRoleAction({
      name: "Via action",
      grants: [{ key: "roles.view", scope: null }],
    });
    expect(res).toMatchObject({ ok: true, data: { key: "via_action" } });
  });

  it("validation errors are returned, not thrown", async () => {
    as(ctx.admin);
    const res = await createRoleAction({ name: "" });
    expect(res).toMatchObject({ ok: false, code: "VALIDATION" });
  });

  it("unexpected errors return a generic message", async () => {
    mockedGetActor.mockRejectedValue(new Error("db exploded: secret detail"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await createRoleAction({ name: "X role" });
    expect(res).toEqual({
      ok: false,
      code: "INTERNAL",
      message: "Something went wrong. Please try again.",
    });
    spy.mockRestore();
  });
});
