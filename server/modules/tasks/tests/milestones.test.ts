// Milestones (T5, D9) and progress display (C4): permissions and project
// visibility, create / edit / reorder, completion and cancellation with the
// open-task confirmation, read-only projects, leaf-only progress within the
// viewer's task scope, overdue, audit privacy and a lock race. Synthetic
// data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import {
  changeMilestoneStatus,
  createMilestone,
  getMilestone,
  listProjectMilestones,
  reorderMilestones,
  updateMilestone,
} from "@/server/modules/tasks/milestone-service";
import { progressLabel, progressOf } from "@/server/modules/tasks/progress";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { withProjectScope } from "../../projects/tests/helpers";
import {
  archiveProject,
  cancelTask,
  completeProject,
  completeTask,
  insertTask,
} from "./helpers";
import {
  EVERYTHING,
  auditOf,
  blob,
  employeeWith,
  milestoneOf,
  onTeam,
  serviceWorld,
  taskOf,
} from "./service-helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof serviceWorld>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

const SECRET = "Synthetic secret milestone description";

async function milestoneIn(
  projectId = w.projectId,
  over: Record<string, unknown> = {},
) {
  return createMilestone(w.boss.actor, {
    projectId,
    name: "Synthetic Milestone",
    ...over,
  });
}

describe("progress display (C4)", () => {
  it("never shows 0% for an empty or fully cancelled set", () => {
    expect(progressOf({ leaves: 0, completed: 0, cancelled: 0 })).toEqual({
      state: "empty",
    });
    expect(
      progressLabel(progressOf({ leaves: 0, completed: 0, cancelled: 0 })),
    ).toBe("No tasks yet");
    const allCancelled = progressOf({ leaves: 3, completed: 0, cancelled: 3 });
    expect(allCancelled).toEqual({ state: "all_cancelled", cancelled: 3 });
    expect(progressLabel(allCancelled)).toBe("All tasks cancelled");
  });

  it("excludes cancelled tasks from the total and counts them separately", () => {
    const p = progressOf({ leaves: 4, completed: 2, cancelled: 1 });
    expect(p).toEqual({
      state: "progress",
      done: 2,
      total: 3,
      cancelled: 1,
      percent: 66,
    });
    expect(progressLabel(p)).toBe("2 of 3 done (66%) · 1 cancelled");
    expect(
      progressLabel(progressOf({ leaves: 2, completed: 0, cancelled: 0 })),
    ).toBe("0 of 2 done (0%)");
    expect(progressOf({ leaves: 2, completed: 2, cancelled: 0 })).toMatchObject(
      {
        percent: 100,
      },
    );
  });
});

describe("permissions and visibility", () => {
  it("writes need tasks.manage_milestones; reads need tasks.view", async () => {
    const viewer = await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
      ],
      "Milestone Viewer",
    );
    await milestoneIn();
    expect(
      await errorCode(
        createMilestone(viewer.actor, { projectId: w.projectId, name: "No" }),
      ),
    ).toBe("FORBIDDEN");
    const list = await listProjectMilestones(viewer.actor, w.projectId);
    expect(list.rows).toHaveLength(1);
    expect(list.allowed.manage).toBe(false);
    // Managers see the open-task count; plain viewers do not.
    expect(list.rows[0].openTasks).toBeUndefined();
    const projectsOnly = await employeeWith(
      [["projects.view", "all"]],
      "Projects Only",
    );
    expect(
      await errorCode(listProjectMilestones(projectsOnly.actor, w.projectId)),
    ).toBe("FORBIDDEN");
  });

  it("projects outside the viewer's projects.view scope are not found (C2)", async () => {
    const outsider = await employeeWith(
      withProjectScope(EVERYTHING, "assigned"),
      "Outsider",
    );
    const { milestoneId } = await milestoneIn();
    expect(
      await errorCode(listProjectMilestones(outsider.actor, w.projectId)),
    ).toBe("NOT_FOUND");
    expect(await errorCode(getMilestone(outsider.actor, milestoneId))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        createMilestone(outsider.actor, { projectId: w.projectId, name: "X" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        updateMilestone(outsider.actor, {
          milestoneId,
          expectedVersion: 1,
          name: "Y",
        }),
      ),
    ).toBe("NOT_FOUND");
    // On the team: visible and manageable.
    await onTeam(w.projectId, outsider.user.id);
    expect(
      (await listProjectMilestones(outsider.actor, w.projectId)).rows,
    ).toHaveLength(1);
    expect(
      await errorCode(
        updateMilestone(outsider.actor, {
          milestoneId,
          expectedVersion: 1,
          name: "Renamed by team member",
        }),
      ),
    ).toBe("OK");
  });

  it("missing records are not found; the module switch applies", async () => {
    const MISSING = "00000000-0000-4000-8000-000000000000";
    expect(await errorCode(getMilestone(w.boss.actor, MISSING))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        createMilestone(w.boss.actor, { projectId: MISSING, name: "X" }),
      ),
    ).toBe("NOT_FOUND");
    const existing = await milestoneIn();
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: false });
    // Writes with the actor loaded before the switch are re-checked under lock.
    expect(await errorCode(milestoneIn())).toBe("MODULE_DISABLED");
    expect(
      await errorCode(
        updateMilestone(w.boss.actor, {
          milestoneId: existing.milestoneId,
          expectedVersion: 1,
          name: "Renamed",
        }),
      ),
    ).toBe("MODULE_DISABLED");
    // Reads use the request's actor, loaded per request: reload after the
    // switch (Super Admin included).
    const boss = await actorOf(w.boss.user.id);
    const sa = await actorOf(ctx.users.superAdmin.id);
    expect(await errorCode(listProjectMilestones(boss, w.projectId))).toBe(
      "MODULE_DISABLED",
    );
    expect(await errorCode(listProjectMilestones(sa, w.projectId))).toBe(
      "MODULE_DISABLED",
    );
    expect(await errorCode(getMilestone(sa, existing.milestoneId))).toBe(
      "MODULE_DISABLED",
    );
    expect((await milestoneOf(existing.milestoneId)).name).toBe(
      "Synthetic Milestone",
    );
  });
});

describe("create and edit", () => {
  it("creates in order with defaults; audits without description text", async () => {
    const a = await milestoneIn(w.projectId, {
      name: "Discovery",
      dueDate: "2027-01-31",
      description: SECRET,
    });
    const b = await milestoneIn(w.projectId, { name: "Delivery" });
    const ma = await milestoneOf(a.milestoneId);
    expect(ma).toMatchObject({
      name: "Discovery",
      dueDate: "2027-01-31",
      status: "open",
      visibility: "internal",
      sortOrder: 10,
      description: SECRET,
    });
    expect((await milestoneOf(b.milestoneId)).sortOrder).toBe(20);
    const [created] = await auditOf("milestone", a.milestoneId);
    expect(created.action).toBe("milestone.created");
    expect(created.after).toMatchObject({
      projectId: w.projectId,
      name: "Discovery",
      descriptionChanged: true,
    });
    expect(blob(created)).not.toContain(SECRET);
  });

  it("validates input", async () => {
    for (const bad of [
      { name: "" },
      { name: "<script>" },
      { name: "x".repeat(201) },
      { name: "Ok", description: "x".repeat(10_001) },
      { name: "Ok", dueDate: "2027-02-30" },
      { name: "Ok", visibility: "public" },
    ]) {
      expect(
        await errorCode(
          createMilestone(w.boss.actor, { projectId: w.projectId, ...bad }),
        ),
      ).toBe("VALIDATION");
    }
  });

  it("edits partially with optimistic locking; description changes are markers only", async () => {
    const { milestoneId } = await milestoneIn();
    const r = await updateMilestone(w.boss.actor, {
      milestoneId,
      expectedVersion: 1,
      name: "Renamed",
      description: SECRET,
      visibility: "client_visible",
    });
    expect(r).toEqual({ changed: true, version: 2 });
    expect(
      await updateMilestone(w.boss.actor, {
        milestoneId,
        expectedVersion: 2,
        name: "Renamed",
      }),
    ).toEqual({ changed: false, version: 2 });
    expect(
      await errorCode(
        updateMilestone(w.boss.actor, {
          milestoneId,
          expectedVersion: 1,
          name: "Stale",
        }),
      ),
    ).toBe("CONFLICT");
    // Clearing the due date and description.
    await updateMilestone(w.boss.actor, {
      milestoneId,
      expectedVersion: 2,
      dueDate: "",
      description: "",
    });
    const m = await milestoneOf(milestoneId);
    expect(m).toMatchObject({
      name: "Renamed",
      visibility: "client_visible",
      dueDate: null,
      description: null,
      version: 3,
    });
    const entries = await auditOf("milestone", milestoneId);
    expect(entries.map((e) => e.action)).toEqual([
      "milestone.created",
      "milestone.updated",
      "milestone.updated",
    ]);
    expect(entries[1].before).toEqual({
      name: "Synthetic Milestone",
      visibility: "internal",
    });
    expect(entries[1].after).toEqual({
      name: "Renamed",
      visibility: "client_visible",
      descriptionChanged: true,
    });
    expect(blob(entries)).not.toContain(SECRET);
  });

  it("reorders when every milestone is listed once", async () => {
    const a = (await milestoneIn()).milestoneId;
    const b = (await milestoneIn()).milestoneId;
    const c = (await milestoneIn()).milestoneId;
    expect(
      await reorderMilestones(w.boss.actor, {
        projectId: w.projectId,
        orderedIds: [c, a, b],
      }),
    ).toEqual({ changed: true });
    const list = await listProjectMilestones(w.boss.actor, w.projectId);
    expect(list.rows.map((r) => r.id)).toEqual([c, a, b]);
    expect(
      await errorCode(
        reorderMilestones(w.boss.actor, {
          projectId: w.projectId,
          orderedIds: [c, a],
        }),
      ),
    ).toBe("CONFLICT");
    expect((await auditOf("milestone", c)).at(-1)).toMatchObject({
      action: "milestone.reordered",
      before: { sortOrder: 30 },
      after: { sortOrder: 10 },
    });
  });
});

describe("completion, cancellation and reopening", () => {
  it("needs a confirmation of the open tasks linked; the tasks stay linked", async () => {
    const { milestoneId } = await milestoneIn();
    const t1 = await insertTask(pool, w.projectId, w.boss.user.id, {
      milestoneId,
    });
    await insertTask(pool, w.projectId, w.boss.user.id, {
      milestoneId,
      status: "Blocked",
    });
    const done = await insertTask(pool, w.projectId, w.boss.user.id, {
      milestoneId,
    });
    await completeTask(pool, done);

    const list = await listProjectMilestones(w.boss.actor, w.projectId);
    expect(list.rows[0].openTasks).toBe(2);

    await expect(
      changeMilestoneStatus(w.boss.actor, {
        milestoneId,
        expectedVersion: 1,
        status: "completed",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { openTasks: 2, needsConfirmation: true },
    });
    expect(
      await errorCode(
        changeMilestoneStatus(w.boss.actor, {
          milestoneId,
          expectedVersion: 1,
          status: "completed",
          confirmedOpenTasks: 1,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await milestoneOf(milestoneId)).status).toBe("open");

    const r = await changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 1,
      status: "completed",
      confirmedOpenTasks: 2,
    });
    expect(r).toEqual({ version: 2, status: "completed", openTasks: 2 });
    const m = await milestoneOf(milestoneId);
    expect(m.completedAt).not.toBeNull();
    expect(m.completedBy).toBe(w.boss.user.id);
    expect((await taskOf(t1)).milestoneId).toBe(milestoneId);

    // Closed to closed is refused; reopen first.
    expect(
      await errorCode(
        changeMilestoneStatus(w.boss.actor, {
          milestoneId,
          expectedVersion: 2,
          status: "cancelled",
          confirmedOpenTasks: 2,
        }),
      ),
    ).toBe("CONFLICT");
    await changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 2,
      status: "open",
    });
    expect(await milestoneOf(milestoneId)).toMatchObject({
      status: "open",
      completedAt: null,
      completedBy: null,
    });
    await changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 3,
      status: "cancelled",
      confirmedOpenTasks: 2,
    });
    expect((await milestoneOf(milestoneId)).cancelledBy).toBe(w.boss.user.id);
    expect(
      (await auditOf("milestone", milestoneId)).map((e) => e.action),
    ).toEqual([
      "milestone.created",
      "milestone.completed",
      "milestone.reopened",
      "milestone.cancelled",
    ]);
    // Already in the requested status.
    expect(
      await errorCode(
        changeMilestoneStatus(w.boss.actor, {
          milestoneId,
          expectedVersion: 4,
          status: "cancelled",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("completes without confirmation when no open task is linked", async () => {
    const { milestoneId } = await milestoneIn();
    expect(
      await changeMilestoneStatus(w.boss.actor, {
        milestoneId,
        expectedVersion: 1,
        status: "completed",
      }),
    ).toMatchObject({ status: "completed", openTasks: 0 });
  });

  it("a task linked while the completion waits is seen: confirmation needed again", async () => {
    const { milestoneId } = await milestoneIn();
    const a = await openConnection();
    await a.client.query("begin");
    // task_guard locks the milestone FOR SHARE.
    await insertTask(a.client, w.projectId, w.boss.user.id, { milestoneId });
    const pending = changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 1,
      status: "completed",
      confirmedOpenTasks: 0,
    }).catch((e) => e);
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    expect(await pending).toMatchObject({
      code: "CONFLICT",
      details: { openTasks: 1, needsConfirmation: true },
    });
    expect((await milestoneOf(milestoneId)).status).toBe("open");
  });
});

describe("read-only projects", () => {
  it("a completed project's milestones are read-only; an archived one too", async () => {
    const { milestoneId } = await milestoneIn();
    await changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 1,
      status: "completed",
    });
    await completeProject(pool, w.projectId);
    await expect(
      updateMilestone(w.boss.actor, {
        milestoneId,
        expectedVersion: 2,
        name: "Closed",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/completed or cancelled/),
    });
    expect(await errorCode(milestoneIn())).toBe("CONFLICT");
    let list = await listProjectMilestones(w.boss.actor, w.projectId);
    expect(list.allowed.manage).toBe(false);
    expect(list.readOnlyReason).toMatch(/completed or cancelled/);

    await archiveProject(pool, w.projectId);
    await expect(
      changeMilestoneStatus(w.boss.actor, {
        milestoneId,
        expectedVersion: 2,
        status: "open",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/archived/),
    });
    list = await listProjectMilestones(w.boss.actor, w.projectId);
    expect(list.readOnlyReason).toMatch(/archived/);
    expect((await milestoneOf(milestoneId)).version).toBe(2);
  });
});

describe("progress and overdue in the list", () => {
  it("counts leaf tasks only, within the viewer's task scope", async () => {
    const { milestoneId } = await milestoneIn();
    const boss = w.boss.user.id;
    const a = await insertTask(pool, w.projectId, boss, { milestoneId });
    await completeTask(pool, a);
    await insertTask(pool, w.projectId, boss, { milestoneId });
    const c = await insertTask(pool, w.projectId, boss, { milestoneId });
    await cancelTask(pool, c);
    // A linked parent is not a leaf; its linked subtask is.
    const parent = await insertTask(pool, w.projectId, boss, { milestoneId });
    const child = await insertTask(pool, w.projectId, boss, {
      milestoneId,
      parentId: parent,
    });
    await completeTask(pool, child);

    const list = await listProjectMilestones(w.boss.actor, w.projectId);
    expect(list.rows[0].progress).toEqual({
      state: "progress",
      done: 2,
      total: 3,
      cancelled: 1,
      percent: 66,
    });

    // An Own-scope viewer counts only their own tasks.
    const own = await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "own"],
      ],
      "Own Counter",
    );
    expect(
      (await listProjectMilestones(own.actor, w.projectId)).rows[0].progress,
    ).toEqual({ state: "empty" });
    await onTeam(w.projectId, own.user.id);
    const mine = await insertTask(pool, w.projectId, own.user.id, {
      milestoneId,
    });
    await cancelTask(pool, mine);
    expect(
      (await listProjectMilestones(own.actor, w.projectId)).rows[0].progress,
    ).toEqual({ state: "all_cancelled", cancelled: 1 });
  });

  it("an open milestone due before today (company timezone) is overdue; a completed one is not", async () => {
    const yesterday = addDays(companyToday(), -1);
    const late = await milestoneIn(w.projectId, { dueDate: yesterday });
    const today = await milestoneIn(w.projectId, { dueDate: companyToday() });
    const done = await milestoneIn(w.projectId, { dueDate: yesterday });
    await changeMilestoneStatus(w.boss.actor, {
      milestoneId: done.milestoneId,
      expectedVersion: 1,
      status: "completed",
    });
    const rows = (await listProjectMilestones(w.boss.actor, w.projectId)).rows;
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by(late.milestoneId).overdue).toBe(true);
    expect(by(today.milestoneId).overdue).toBe(false);
    expect(by(done.milestoneId).overdue).toBe(false);
    expect((await getMilestone(w.boss.actor, late.milestoneId)).overdue).toBe(
      true,
    );
  });
});
