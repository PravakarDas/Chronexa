import { count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { writeAudit } from "@/server/core/audit/write";
import { assignRole } from "@/server/modules/access/assignment-service";
import { createRole } from "@/server/modules/access/role-service";
import { employee } from "@/server/modules/access/schema";
import {
  csvCell,
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createRoleWithGrants, createUser, roleIdByKey } from "@/test/fixtures";
import { testRegistry } from "@/test/test-registry";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

describe("audit visibility", () => {
  it("all scope sees every entry; own scope only the viewer's actions", async () => {
    await createRole(ctx.admin, { name: "By admin" });
    await writeAudit(db, {
      actorUserId: ctx.manager.userId,
      actorType: "employee",
      action: "test.manager_action",
      entityType: "role",
    });
    const all = await listAuditEntries(ctx.admin);
    expect(all.scope).toBe("all");
    expect(all.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        "access.bootstrap",
        "role.created",
        "test.manager_action",
      ]),
    );
    const own = await listAuditEntries(ctx.manager);
    expect(own.scope).toBe("own");
    expect(own.rows.map((r) => r.action)).toEqual(["test.manager_action"]);
    expect(await errorCode(listAuditEntries(ctx.developer))).toBe("FORBIDDEN");
  });

  it("includes the actor's name and filters by action", async () => {
    await createRole(ctx.admin, { name: "Filtered" });
    const { rows } = await listAuditEntries(ctx.admin, {
      action: "role.created",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].actorName).toBe(ctx.admin.name);
  });

  it("rejects malformed filters", async () => {
    expect(
      await errorCode(
        listAuditEntries(ctx.admin, { action: "x'; drop table" }),
      ),
    ).toBe("VALIDATION");
  });

  it("role history includes assignments to and from the role", async () => {
    const r = await createRole(ctx.admin, { name: "Team" });
    await assignRole(ctx.admin, {
      employeeUserId: ctx.users.developer.id,
      roleId: r.id,
      expectedCurrentRoleId: await roleIdByKey("developer"),
    });
    const { rows } = await listAuditEntries(ctx.admin, { relatedRoleId: r.id });
    expect(rows.map((x) => x.action).sort()).toEqual([
      "employee.role_assigned",
      "role.created",
    ]);
  });

  it("masks sensitive fields of the audited entity with the viewer's field permissions", async () => {
    await writeAudit(db, {
      actorUserId: ctx.admin.userId,
      actorType: "employee",
      action: "thing.updated",
      entityType: "thing",
      before: { title: "A", price: "10.00", internalNote: "n" },
      after: { title: "B", price: "12.00", internalNote: "m" },
    });
    const viewerRole = await createRoleWithGrants("viewer", [
      ["audit.view", "all"],
      ["things.fields.financials.read", null],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: viewerRole.id });
    const viewer = await actorOf(u.id, testRegistry);
    const { rows } = await listAuditEntries(
      viewer,
      { entityType: "thing" },
      testRegistry,
    );
    expect(rows[0].before).toEqual({ title: "A", price: "10.00" });
    expect(rows[0].after).toEqual({ title: "B", price: "12.00" });
    const sa = await actorOf(ctx.users.superAdmin.id, testRegistry);
    expect(
      (await listAuditEntries(sa, { entityType: "thing" }, testRegistry))
        .rows[0].after,
    ).toHaveProperty("internalNote");
  });
});

describe("audit export", () => {
  it("exports CSV within the export scope and audits the export", async () => {
    await createRole(ctx.admin, { name: "Exported" });
    const res = await exportAuditCsv(ctx.admin);
    const lines = res.csv.trim().split("\r\n");
    expect(lines[0]).toContain('"occurred_at_utc"');
    expect(res.rowCount).toBe(lines.length - 1);
    expect(res.truncated).toBe(false);
    const [entry] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "audit.exported"));
    expect(entry.after).toMatchObject({ rowCount: res.rowCount, scope: "all" });
  });

  it("own export scope only includes the viewer's actions", async () => {
    const exporter = await createRoleWithGrants("exporter", [
      ["audit.view", "own"],
      ["audit.export", "own"],
    ]);
    const u = await createUser();
    await db.insert(employee).values({ userId: u.id, roleId: exporter.id });
    const res = await exportAuditCsv(await actorOf(u.id));
    expect(res.rowCount).toBe(0);
  });

  it("requires audit.export", async () => {
    expect(await errorCode(exportAuditCsv(ctx.manager))).toBe("FORBIDDEN");
  });

  it("neutralises spreadsheet formulas", () => {
    expect(csvCell("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
    expect(csvCell("+1")).toBe(`"'+1"`);
    expect(csvCell("@cmd")).toBe(`"'@cmd"`);
    expect(csvCell('say "hi"')).toBe(`"say ""hi"""`);
    expect(csvCell(null)).toBe(`""`);
  });
});

describe("every change is audited exactly once", () => {
  it("counts entries per operation", async () => {
    const n = async () =>
      Number((await db.select({ n: count() }).from(auditLog))[0].n);
    const start = await n();
    const r = await createRole(ctx.admin, { name: "Counted" });
    expect(await n()).toBe(start + 1);
    await assignRole(ctx.admin, {
      employeeUserId: ctx.users.developer.id,
      roleId: r.id,
      expectedCurrentRoleId: await roleIdByKey("developer"),
    });
    expect(await n()).toBe(start + 2);
  });
});
