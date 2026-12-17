// Task status administration (T4): permission, invariants (service and
// database), inactive statuses on existing tasks, audit entries, the
// advisory-lock serialisation, and the error translation table. Synthetic
// data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { auditLog } from "@/server/core/audit/schema";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { TASK_DB_MESSAGES } from "@/server/modules/tasks/constants";
import { TASK_GUARD_MESSAGES } from "@/server/modules/tasks/errors";
import { taskStatus } from "@/server/modules/tasks/schema";
import {
  activateTaskStatus,
  createTaskStatus,
  deactivateTaskStatus,
  listTaskStatuses,
  listTaskStatusesForAdmin,
  reorderTaskStatuses,
  setDefaultTaskStatus,
  updateTaskStatus,
} from "@/server/modules/tasks/status-service";
import { createTask } from "@/server/modules/tasks/task-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  pgErrorOf,
  releaseConnections,
} from "@/test/locks";
import { employeeWith } from "../../clients/tests/helpers";
import { expectDbError, insertProject, insertTask, makeWorld } from "./helpers";
import { serviceWorld, taskOf } from "./service-helpers";

const MIGRATION = readFileSync(
  join(process.cwd(), "db/migrations/0009_task_milestone_management.sql"),
  "utf8",
);

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let admin: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  admin = await employeeWith(
    [
      ["tasks.view", "all"],
      ["tasks.manage_statuses", null],
    ],
    "Task Status Admin",
  );
});

afterEach(async () => {
  await releaseConnections();
});

async function statuses() {
  return db.select().from(taskStatus).orderBy(asc(taskStatus.sortOrder));
}

async function byLabel(label: string) {
  const [r] = await db
    .select()
    .from(taskStatus)
    .where(eq(taskStatus.label, label));
  if (!r) throw new Error(`No task status ${label}`);
  return r;
}

async function statusAudit(action: string) {
  return db
    .select({
      entityId: auditLog.entityId,
      before: auditLog.before,
      after: auditLog.after,
    })
    .from(auditLog)
    .where(
      and(eq(auditLog.entityType, "task_status"), eq(auditLog.action, action)),
    );
}

describe("translation table", () => {
  it("every database message the services translate is raised by migration 0009", () => {
    for (const message of Object.keys(TASK_GUARD_MESSAGES)) {
      expect(MIGRATION).toContain(`'${message.replace(/'/g, "''")}'`);
    }
  });

  it("every translated message keeps its own meaning (no raw database text leaks)", () => {
    for (const [raw, friendly] of Object.entries(TASK_GUARD_MESSAGES)) {
      expect(friendly.length).toBeGreaterThan(0);
      expect(friendly).not.toMatch(/REPEATABLE READ|trigger|SQL/);
      expect(Object.values(TASK_DB_MESSAGES)).toContain(raw);
    }
  });
});

describe("permission", () => {
  it("needs tasks.manage_statuses; tasks.view lists statuses only", async () => {
    const viewer = await employeeWith([["tasks.view", "own"]], "Viewer");
    expect(await errorCode(listTaskStatusesForAdmin(viewer.actor))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(
        createTaskStatus(viewer.actor, { label: "X", category: "open" }),
      ),
    ).toBe("FORBIDDEN");
    const list = await listTaskStatuses(viewer.actor);
    expect(list.map((s) => s.label)).toEqual([
      "To Do",
      "In Progress",
      "In Review",
      "Blocked",
      "Done",
      "Cancelled",
    ]);
    const none = await employeeWith([], "Nobody");
    expect(await errorCode(listTaskStatuses(none.actor))).toBe("FORBIDDEN");
  });

  it("is refused while the Tasks module is disabled (Super Admin included)", async () => {
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: false });
    // Actors loaded before the switch: every write re-reads the actor (and
    // the module settings) under lock, so a stale actor is refused too.
    expect(
      await errorCode(
        createTaskStatus(ctx.superAdmin, { label: "X", category: "open" }),
      ),
    ).toBe("MODULE_DISABLED");
    expect(
      await errorCode(
        createTaskStatus(admin.actor, { label: "Y", category: "open" }),
      ),
    ).toBe("MODULE_DISABLED");
    // Reads use the actor of the request, loaded per request (as in
    // production, and as the Clients module tests do): reload after the switch.
    const sa = await actorOf(ctx.users.superAdmin.id);
    const fresh = await actorOf(admin.user.id);
    expect(await errorCode(listTaskStatusesForAdmin(sa))).toBe(
      "MODULE_DISABLED",
    );
    expect(await errorCode(listTaskStatusesForAdmin(fresh))).toBe(
      "MODULE_DISABLED",
    );
    expect(await errorCode(listTaskStatuses(fresh))).toBe("MODULE_DISABLED");
    expect(
      (await statuses()).some((s) => s.label === "X" || s.label === "Y"),
    ).toBe(false);
  });

  it("a permission revoked after the request started is enforced under lock", async () => {
    const { roleId } = admin;
    await pool.query(
      "delete from role_permission where role_id = $1 and permission_key = 'tasks.manage_statuses'",
      [roleId],
    );
    // The actor object still carries the old grant; the service re-reads it.
    expect(
      await errorCode(
        createTaskStatus(admin.actor, { label: "Stale", category: "open" }),
      ),
    ).toBe("FORBIDDEN");
    expect((await statuses()).some((s) => s.label === "Stale")).toBe(false);
  });
});

describe("administration", () => {
  it("creates, renames and recolours; categories never change; labels are unique", async () => {
    const { statusId } = await createTaskStatus(admin.actor, {
      label: "Testing",
      category: "open",
      color: "teal",
    });
    const created = (await statuses()).find((s) => s.id === statusId);
    expect(created).toMatchObject({
      label: "Testing",
      category: "open",
      color: "teal",
      isActive: true,
      isDefault: false,
      sortOrder: 70,
    });
    const r = await updateTaskStatus(admin.actor, {
      statusId,
      expectedVersion: 1,
      label: "QA",
      color: "orange",
    });
    expect(r).toEqual({ changed: true, version: 2 });
    // Unchanged values are not a change.
    expect(
      await updateTaskStatus(admin.actor, {
        statusId,
        expectedVersion: 2,
        label: "QA",
      }),
    ).toEqual({ changed: false, version: 2 });
    // category is not an input
    await updateTaskStatus(admin.actor, {
      statusId,
      expectedVersion: 2,
      category: "completed",
      label: "QA 2",
    });
    expect((await statuses()).find((s) => s.id === statusId)?.category).toBe(
      "open",
    );
    // Labels are unique, case-insensitively (friendly conflict).
    await expect(
      createTaskStatus(admin.actor, { label: "qa 2", category: "open" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A status with this label already exists.",
    });
    expect(
      await errorCode(
        createTaskStatus(admin.actor, {
          label: "Pink",
          category: "open",
          color: "pink",
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        createTaskStatus(admin.actor, { label: "<b>", category: "open" }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        createTaskStatus(admin.actor, { label: "Weird", category: "paused" }),
      ),
    ).toBe("VALIDATION");
  });

  it("a stale version is refused and nothing changes", async () => {
    const s = await byLabel("In Review");
    expect(
      await errorCode(
        updateTaskStatus(admin.actor, {
          statusId: s.id,
          expectedVersion: s.version + 1,
          label: "Review",
        }),
      ),
    ).toBe("CONFLICT");
    expect((await byLabel("In Review")).version).toBe(s.version);
  });

  it("a missing status is not found", async () => {
    expect(
      await errorCode(
        deactivateTaskStatus(admin.actor, {
          statusId: "00000000-0000-4000-8000-000000000000",
          expectedVersion: 1,
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("the default status and the last active status of a category cannot be deactivated", async () => {
    const def = await byLabel("To Do");
    expect(
      await errorCode(
        deactivateTaskStatus(admin.actor, {
          statusId: def.id,
          expectedVersion: def.version,
        }),
      ),
    ).toBe("CONFLICT");
    for (const label of ["Blocked", "Done", "Cancelled"]) {
      const s = await byLabel(label);
      expect(
        await errorCode(
          deactivateTaskStatus(admin.actor, {
            statusId: s.id,
            expectedVersion: s.version,
          }),
        ),
      ).toBe("CONFLICT");
    }
    // With a second on-hold status, one may be deactivated, not both.
    const hold = await byLabel("Blocked");
    const { statusId } = await createTaskStatus(admin.actor, {
      label: "Waiting",
      category: "on_hold",
    });
    await deactivateTaskStatus(admin.actor, {
      statusId: hold.id,
      expectedVersion: hold.version,
    });
    expect(
      await errorCode(
        deactivateTaskStatus(admin.actor, { statusId, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
    // Already inactive / already active.
    expect(
      await errorCode(
        deactivateTaskStatus(admin.actor, {
          statusId: hold.id,
          expectedVersion: hold.version + 1,
        }),
      ),
    ).toBe("CONFLICT");
    await activateTaskStatus(admin.actor, {
      statusId: hold.id,
      expectedVersion: hold.version + 1,
    });
    expect((await byLabel("Blocked")).isActive).toBe(true);
  });

  it("the database enforces one active status per category and exactly one default", async () => {
    const hold = await byLabel("Blocked");
    const last = await pool
      .query("update task_status set is_active = false where id = $1", [
        hold.id,
      ])
      .catch((e) => e);
    expect(last).toMatchObject({
      code: "23514",
      message: TASK_DB_MESSAGES.statusSetActive,
    });
    const def = await byLabel("To Do");
    const none = await pool
      .query("update task_status set is_default = false where id = $1", [
        def.id,
      ])
      .catch((e) => e);
    expect(none).toMatchObject({
      code: "23514",
      message: TASK_DB_MESSAGES.statusSetDefault,
    });
    const prog = await byLabel("In Progress");
    const two = await pool
      .query("update task_status set is_default = true where id = $1", [
        prog.id,
      ])
      .catch((e) => e);
    expect(two.code).toBe("23505");
    const del = await pool
      .query("delete from task_status where id = $1", [prog.id])
      .catch((e) => e);
    expect(del.code).toBe("42501");
    const cat = await pool
      .query("update task_status set category = 'completed' where id = $1", [
        prog.id,
      ])
      .catch((e) => e);
    expect(cat.code).toBe("42501");
  });

  it("changing the default clears the previous one; only an active open status can be the default", async () => {
    const prog = await byLabel("In Progress");
    await setDefaultTaskStatus(admin.actor, {
      statusId: prog.id,
      expectedVersion: prog.version,
    });
    expect(
      (await statuses()).filter((s) => s.isDefault).map((s) => s.label),
    ).toEqual(["In Progress"]);
    const hold = await byLabel("Blocked");
    expect(
      await errorCode(
        setDefaultTaskStatus(admin.actor, {
          statusId: hold.id,
          expectedVersion: hold.version,
        }),
      ),
    ).toBe("CONFLICT");
    const review = await byLabel("In Review");
    await deactivateTaskStatus(admin.actor, {
      statusId: review.id,
      expectedVersion: review.version,
    });
    expect(
      await errorCode(
        setDefaultTaskStatus(admin.actor, {
          statusId: review.id,
          expectedVersion: review.version + 1,
        }),
      ),
    ).toBe("CONFLICT");
    const [audit] = await statusAudit("task_status.default_changed");
    expect(audit.after).toMatchObject({
      defaultStatusId: prog.id,
      defaultLabel: "In Progress",
    });
    expect(audit.before).toMatchObject({ defaultLabel: "To Do" });
  });

  it("new tasks start in the default status", async () => {
    const { boss, projectId } = await serviceWorld();
    const prog = await byLabel("In Progress");
    await setDefaultTaskStatus(admin.actor, {
      statusId: prog.id,
      expectedVersion: prog.version,
    });
    const { taskId } = await createTask(boss.actor, {
      projectId,
      name: "Starts in the new default",
    });
    expect((await taskOf(taskId)).statusId).toBe(prog.id);
  });

  it("reorder must list every status once", async () => {
    const ids = (await statuses()).map((s) => s.id);
    const reversed = [...ids].reverse();
    expect(
      await reorderTaskStatuses(admin.actor, { orderedIds: reversed }),
    ).toEqual({ changed: true });
    expect((await statuses()).map((s) => s.id)).toEqual(reversed);
    expect(
      await reorderTaskStatuses(admin.actor, { orderedIds: reversed }),
    ).toEqual({ changed: false });
    expect(
      await errorCode(
        reorderTaskStatuses(admin.actor, { orderedIds: reversed.slice(1) }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        reorderTaskStatuses(admin.actor, {
          orderedIds: [...reversed.slice(1), reversed[1]],
        }),
      ),
    ).toBe("CONFLICT");
    const [audit] = await statusAudit("task_status.reordered");
    expect(audit.entityId).toBeNull();
  });

  it("every change is audited", async () => {
    const { statusId } = await createTaskStatus(admin.actor, {
      label: "Audited",
      category: "open",
    });
    await updateTaskStatus(admin.actor, {
      statusId,
      expectedVersion: 1,
      color: "blue",
    });
    await deactivateTaskStatus(admin.actor, { statusId, expectedVersion: 2 });
    await activateTaskStatus(admin.actor, { statusId, expectedVersion: 3 });
    for (const action of [
      "task_status.created",
      "task_status.updated",
      "task_status.deactivated",
      "task_status.activated",
    ]) {
      const rows = await statusAudit(action);
      expect(rows.map((r) => r.entityId)).toEqual([statusId]);
    }
    const [updated] = await statusAudit("task_status.updated");
    expect(updated.before).toEqual({ color: "gray" });
    expect(updated.after).toEqual({ color: "blue" });
  });
});

describe("inactive statuses and usage counts", () => {
  it("stay on tasks, are counted, and cannot be newly chosen (database)", async () => {
    const { boss, clientId } = await makeWorld();
    const projectId = await insertProject(pool, clientId, boss);
    const { statusId } = await createTaskStatus(admin.actor, {
      label: "Design",
      category: "open",
    });
    const t = await insertTask(pool, projectId, boss, { status: "Design" });
    await deactivateTaskStatus(admin.actor, { statusId, expectedVersion: 1 });
    expect((await taskOf(t)).statusId).toBe(statusId);
    const rows = await listTaskStatusesForAdmin(admin.actor);
    expect(rows.find((r) => r.id === statusId)).toMatchObject({
      active: false,
      taskCount: 1,
    });
    expect(rows.find((r) => r.label === "To Do")?.taskCount).toBe(0);
    const err = await pgErrorOf(
      insertTask(pool, projectId, boss, { status: "Design" }),
    );
    expectDbError(err, "23514", TASK_DB_MESSAGES.inactiveStatus);
  });
});

describe("concurrency", () => {
  it("status administration is serialised: a waiting deactivation sees the committed one and is refused", async () => {
    const hold = await byLabel("Blocked");
    const { statusId } = await createTaskStatus(admin.actor, {
      label: "Waiting",
      category: "on_hold",
    });
    const a = await openConnection();
    await a.client.query("begin");
    await a.client.query(
      "select pg_advisory_xact_lock(hashtextextended('chronexa:task-statuses', 0))",
    );
    await a.client.query(
      "update task_status set is_active = false, version = version + 1 where id = $1",
      [hold.id],
    );
    const pending = errorCode(
      deactivateTaskStatus(admin.actor, { statusId, expectedVersion: 1 }),
    );
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    expect(await pending).toBe("CONFLICT");
    const active = (await statuses()).filter(
      (s) => s.category === "on_hold" && s.isActive,
    );
    expect(active.map((s) => s.id)).toEqual([statusId]);
  });
});
