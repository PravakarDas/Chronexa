// Task reports (T12): leaf-task progress (no double counting), cancelled
// tasks excluded from totals, overdue and due-soon on the company date
// (Asia/Dhaka) including the day boundary, closed and archived projects
// excluded from overdue, workload per assignee, and scope privacy (hidden
// tasks are never counted). Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  myTaskSummary,
  projectTaskOverview,
  taskWorkload,
} from "@/server/modules/tasks/report-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  PROJECT_ACTIONS,
  withProjectScope,
} from "../../projects/tests/helpers";
import {
  archiveProject,
  assignTask,
  cancelTask,
  completeProject,
  completeTask,
  insertMilestone,
  insertTask,
  setMilestoneStatus,
} from "./helpers";
import {
  employeeWith,
  makeProject,
  onTeam,
  serviceWorld,
  tasksAt,
} from "./service-helpers";

// 2026-12-10 18:30 UTC is 2026-12-11 00:30 in Dhaka (UTC+6).
const DHAKA_MIDNIGHT = new Date("2026-12-10T18:30:00Z");
const DHAKA_EVENING = new Date("2026-12-10T17:30:00Z"); // 23:30 on 2026-12-10 in Dhaka

let w: Awaited<ReturnType<typeof serviceWorld>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("project progress", () => {
  it("counts leaf tasks only and excludes cancelled tasks from the total", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const a = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const b = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const c = await insertTask(pool, w.projectId, w.boss.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id); // d, open
    await completeTask(pool, a);
    await cancelTask(pool, b);
    await completeTask(pool, c);
    const o = await projectTaskOverview(w.boss.actor, w.projectId);
    // Leaves: a (done), b (cancelled), c (done), d (open). Parent not counted.
    expect(o.progress).toEqual({
      state: "progress",
      done: 2,
      total: 3,
      cancelled: 1,
      percent: 66,
    });
    expect(o.openTasks).toBe(2); // parent and d
  });

  it("reports empty and all-cancelled projects without a percentage", async () => {
    expect(
      (await projectTaskOverview(w.boss.actor, w.projectId)).progress,
    ).toEqual({ state: "empty" });
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await cancelTask(pool, t);
    expect(
      (await projectTaskOverview(w.boss.actor, w.projectId)).progress,
    ).toEqual({
      state: "all_cancelled",
      cancelled: 1,
    });
  });

  it("counts milestones by status and overdue open milestones", async () => {
    const m1 = await insertMilestone(pool, w.projectId);
    const m2 = await insertMilestone(pool, w.projectId);
    await insertMilestone(pool, w.projectId);
    await pool.query(
      "update milestone set due_date = '2026-12-01' where id = $1",
      [m1],
    );
    await setMilestoneStatus(pool, m2, "completed");
    const o = await projectTaskOverview(w.boss.actor, w.projectId, {
      now: DHAKA_MIDNIGHT,
    });
    expect(o.milestones).toEqual({
      open: 2,
      completed: 1,
      cancelled: 0,
      overdue: 1,
    });
  });
});

describe("dates in company time", () => {
  it("uses the Dhaka date for overdue and due-soon boundaries", async () => {
    // Due 2026-12-10: overdue from 00:00 on 2026-12-11 in Dhaka.
    await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-12-10",
    });
    // Due 2026-12-18: within 7 days of 2026-12-11, not of 2026-12-10.
    await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-12-18",
    });
    const evening = await myTaskSummary(w.boss.actor, { now: DHAKA_EVENING });
    expect(evening.today).toBe("2026-12-10");
    expect(evening.overdue).toBe(0);
    expect(evening.dueSoon).toBe(1); // only the one due today
    const midnight = await myTaskSummary(w.boss.actor, { now: DHAKA_MIDNIGHT });
    expect(midnight.today).toBe("2026-12-11");
    expect(midnight.overdue).toBe(1);
    expect(midnight.dueSoon).toBe(1); // the one due 2026-12-18
    expect(midnight.open).toBe(2);
  });

  it("excludes closed tasks, and closed or archived projects, from overdue", async () => {
    const done = await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-11-01",
    });
    await completeTask(pool, done);
    const other = await makeProject(w.boss.actor);
    const t = await insertTask(pool, other.projectId, w.boss.user.id, {
      dueDate: "2026-11-01",
    });
    expect(
      (await myTaskSummary(w.boss.actor, { now: DHAKA_MIDNIGHT })).overdue,
    ).toBe(1);
    await cancelTask(pool, t);
    await completeProject(pool, other.projectId);
    await archiveProject(pool, other.projectId);
    const s = await myTaskSummary(w.boss.actor, { now: DHAKA_MIDNIGHT });
    expect(s.overdue).toBe(0);
    expect(s.open).toBe(0);
    expect(
      (
        await projectTaskOverview(w.boss.actor, other.projectId, {
          now: DHAKA_MIDNIGHT,
        })
      ).overdueTasks,
    ).toBe(0);
  });
});

describe("my tasks and workload", () => {
  it("my tasks: owned or currently assigned, open only", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("assigned")],
      "Mine Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    await insertTask(pool, w.projectId, dev.user.id);
    const assigned = await insertTask(pool, w.projectId, w.boss.user.id);
    await assignTask(pool, assigned, dev.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id); // neither
    const s = await myTaskSummary(dev.actor, { now: DHAKA_MIDNIGHT });
    expect(s.open).toBe(2);
    expect(s.next).toHaveLength(2);
  });

  it("workload counts open and overdue tasks per assignee, names only", async () => {
    const dev = await employeeWith([], "Workload Dev");
    await onTeam(w.projectId, dev.user.id);
    const late = await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-11-01",
    });
    const fine = await insertTask(pool, w.projectId, w.boss.user.id);
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    for (const t of [late, fine, done]) await assignTask(pool, t, dev.user.id);
    await completeTask(pool, done);
    const rows = await taskWorkload(w.boss.actor, { now: DHAKA_MIDNIGHT });
    expect(rows).toEqual([
      { userId: dev.user.id, name: dev.user.name, open: 2, overdue: 1 },
    ]);
    expect(JSON.stringify(rows)).not.toContain("@");
  });
});

describe("scope privacy", () => {
  it("never counts tasks or projects the viewer cannot see", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Private Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const mine = await insertTask(pool, w.projectId, dev.user.id);
    await completeTask(pool, mine);
    await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-11-01",
    });
    await insertTask(pool, w.projectId, w.boss.user.id);
    const o = await projectTaskOverview(dev.actor, w.projectId, {
      now: DHAKA_MIDNIGHT,
    });
    expect(o.progress).toEqual({
      state: "progress",
      done: 1,
      total: 1,
      cancelled: 0,
      percent: 100,
    });
    expect(o.openTasks).toBe(0);
    expect(o.overdueTasks).toBe(0);
    expect(o).not.toHaveProperty("hidden");

    await assignTask(
      pool,
      await insertTask(pool, w.projectId, w.boss.user.id),
      w.boss.user.id,
    );
    expect(await taskWorkload(dev.actor, { now: DHAKA_MIDNIGHT })).toEqual([]);

    const stranger = await employeeWith(
      [...withProjectScope(PROJECT_ACTIONS, "own"), ...tasksAt("all")],
      "Stranger",
    );
    expect(
      await errorCode(projectTaskOverview(stranger.actor, w.projectId)),
    ).toBe("NOT_FOUND");
    expect((await myTaskSummary(stranger.actor)).open).toBe(0);
  });
});
