// Time reports (TS5): my day and week (Sunday first), employee and team
// summaries, project and task roll-ups with planned hours and coverage,
// the dashboard figures and the Finance read interface (minutes only).
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { weekStartOf } from "@/lib/company-time";
import { setPlannedHours } from "@/server/modules/timesheets/budget-service";
import { voidEntry } from "@/server/modules/timesheets/entry-service";
import {
  billableMinutesForFinance,
  dashboardTimeSummary,
  employeeTimeSummary,
  financeTimeAccess,
  myDailyTime,
  myWeeklyTime,
  projectTimeSummary,
  taskTimeSummary,
  teamTimeSummary,
  timeQuantitiesForFinance,
} from "@/server/modules/timesheets/report-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { cancelTask, insertTask } from "../../tasks/tests/helpers";
import { blob } from "../../tasks/tests/service-helpers";
import {
  BILLING_READ,
  ESTIMATES_READ,
  SELF_SERVICE,
  daysAgo,
  employeeWith,
  makeProject,
  onTeam,
  recordTime,
  teamMember,
  timeAt,
  timeWorld,
  today,
} from "./helpers";

let w: Awaited<ReturnType<typeof timeWorld>>;
let worker: Awaited<ReturnType<typeof teamMember>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await timeWorld();
  worker = await teamMember(
    w.projectId,
    [...SELF_SERVICE, ...BILLING_READ],
    "Worker",
  );
});

afterEach(async () => {
  await releaseConnections();
});

describe("my time", () => {
  it("lists every day of the range and excludes voided entries", async () => {
    await recordTime(worker.actor, w.projectId, {
      minutes: 60,
      workDate: daysAgo(1),
    });
    const v = await recordTime(worker.actor, w.projectId, {
      minutes: 30,
      workDate: daysAgo(1),
    });
    await voidEntry(worker.actor, {
      entryId: v.entryId,
      expectedVersion: 1,
      reason: "Synthetic",
    });
    const r = await myDailyTime(worker.actor, {
      from: daysAgo(2),
      to: daysAgo(0),
    });
    expect(r.days.map((d) => d.durationMinutes)).toEqual([0, 60, 0]);
    expect(r.total).toEqual({
      durationMinutes: 60,
      billableMinutes: 60,
      nonBillableMinutes: 0,
    });
  });

  it("weeks start on Sunday and group by project", async () => {
    await recordTime(worker.actor, w.projectId, {
      minutes: 45,
      workDate: today(),
    });
    const r = await myWeeklyTime(worker.actor, {});
    expect(r.weekStart).toBe(weekStartOf(today()));
    expect(new Date(`${r.weekStart}T00:00:00Z`).getUTCDay()).toBe(0);
    expect(r.days).toHaveLength(7);
    expect(r.projects).toEqual([
      expect.objectContaining({
        project: expect.objectContaining({ id: w.projectId }),
        durationMinutes: 45,
      }),
    ]);
  });

  it("refuses ranges over a year", async () => {
    expect(
      await errorCode(
        myDailyTime(worker.actor, { from: daysAgo(400), to: daysAgo(0) }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("project and task summaries", () => {
  it("rolls up subtasks, reconciles with hidden tasks and reports planned hours", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const cancelled = await insertTask(pool, w.projectId, w.boss.user.id);
    await recordTime(w.boss.actor, w.projectId, { minutes: 10 });
    await recordTime(w.boss.actor, w.projectId, {
      taskId: parent,
      minutes: 20,
    });
    await recordTime(w.boss.actor, w.projectId, { taskId: child, minutes: 30 });
    await recordTime(w.boss.actor, w.projectId, {
      taskId: cancelled,
      minutes: 40,
    });
    await cancelTask(pool, cancelled);
    await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      taskId: child,
      expectedVersion: null,
      estimatedMinutes: 25,
    });

    const s = await projectTimeSummary(w.boss.actor, {
      projectId: w.projectId,
    });
    expect(s.complete).toBe(true);
    expect(s.allTasksVisible).toBe(true);
    expect(s.total.durationMinutes).toBe(100);
    expect(s.projectLevel.durationMinutes).toBe(10);
    expect(s.restrictedTasks.durationMinutes).toBe(0);
    const line = (id: string) => s.tasks.find((t) => t.id === id)!;
    expect(line(parent).subtree.durationMinutes).toBe(50);
    expect(line(child).own.durationMinutes).toBe(30);
    expect(line(cancelled).own.durationMinutes).toBe(40); // time on cancelled tasks counts
    expect(line(parent).planned.estimatedMinutes).toMatchObject({
      minutes: 25,
      source: "children",
    });
    expect(line(child).estimateVariance).toBe(5);
    expect(s.planned.estimatedMinutes?.effective.minutes).toBe(25);

    // A viewer without tasks.view: entries on tasks are one restricted bucket.
    const noTasks = await teamMember(
      w.projectId,
      [
        ["projects.view", "assigned"],
        ["timesheets.view", "all"],
      ],
      "No Tasks",
    );
    const r = await projectTimeSummary(noTasks.actor, {
      projectId: w.projectId,
    });
    expect(r.total.durationMinutes).toBe(100);
    expect(r.restrictedTasks.durationMinutes).toBe(90);
    expect(r.tasks).toEqual([]);
    expect(r.tasksAvailable).toBe(false);
    expect(r.allTasksVisible).toBe(false);
    expect(r.planned).toEqual({});
    expect(r).not.toHaveProperty("estimateVariance");
    expect(r.total).not.toHaveProperty("billableMinutes");
    expect(blob(r)).not.toContain(parent);
  });

  it("marks totals partial unless the viewer's scope covers the whole project", async () => {
    await recordTime(w.boss.actor, w.projectId, { minutes: 10 });
    await recordTime(worker.actor, w.projectId, { minutes: 20 });
    const own = await projectTimeSummary(worker.actor, {
      projectId: w.projectId,
    });
    expect(own.complete).toBe(false);
    expect(own.total.durationMinutes).toBe(20);
    const lead = await teamMember(
      w.projectId,
      [["projects.view", "assigned"], ...timeAt("assigned")],
      "Lead",
    );
    const assigned = await projectTimeSummary(lead.actor, {
      projectId: w.projectId,
    });
    expect(assigned.complete).toBe(true);
    expect(assigned.total.durationMinutes).toBe(30);
  });

  it("actual and planned completeness are separate; hidden planned values never count as complete", async () => {
    const hidden = await insertTask(pool, w.projectId, w.boss.user.id);
    await recordTime(w.boss.actor, w.projectId, {
      taskId: hidden,
      minutes: 40,
    });
    await setPlannedHours(w.boss.actor, {
      projectId: w.projectId,
      taskId: hidden,
      expectedVersion: null,
      estimatedMinutes: 120,
    });
    // Sees every entry of the project, but not the boss's task.
    const viewer = await teamMember(
      w.projectId,
      [
        ["projects.view", "assigned"],
        ["tasks.view", "own"], // owns no task: the boss's task is hidden
        ...timeAt("all"),
        ...ESTIMATES_READ,
      ],
      "Partial Tasks",
    );
    const s = await projectTimeSummary(viewer.actor, {
      projectId: w.projectId,
    });
    expect(s.complete).toBe(true); // actual: every entry is in scope
    expect(s.total.durationMinutes).toBe(40);
    expect(s.restrictedTasks.durationMinutes).toBe(40);
    expect(s.allTasksVisible).toBe(false);
    expect(s.planned.estimatedMinutes?.tasksTotal).toMatchObject({
      minutes: null,
      partial: true,
    });
    expect(s.planned.estimatedMinutes?.effective.partial).toBe(true);
    expect(blob(s)).not.toContain(hidden);
    // The boss sees every task: the same total is complete.
    const full = await projectTimeSummary(w.boss.actor, {
      projectId: w.projectId,
    });
    expect(full.planned.estimatedMinutes?.tasksTotal).toMatchObject({
      minutes: 120,
      partial: false,
    });
  });

  it("task summary covers own and subtask time", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    await recordTime(w.boss.actor, w.projectId, {
      taskId: parent,
      minutes: 20,
    });
    await recordTime(w.boss.actor, w.projectId, { taskId: child, minutes: 30 });
    const s = await taskTimeSummary(w.boss.actor, { taskId: parent });
    expect(s.own.durationMinutes).toBe(20);
    expect(s.subtree.durationMinutes).toBe(50);
  });
});

describe("employee, team and dashboard summaries", () => {
  it("need view_reports and count only visible entries", async () => {
    await recordTime(worker.actor, w.projectId, { minutes: 20 });
    expect(
      await errorCode(
        employeeTimeSummary(worker.actor, { from: daysAgo(7), to: today() }),
      ),
    ).toBe("FORBIDDEN");
    const s = await employeeTimeSummary(w.boss.actor, {
      from: daysAgo(7),
      to: today(),
    });
    expect(s.employees.map((e) => [e.userId, e.durationMinutes])).toEqual([
      [worker.user.id, 20],
    ]);
    expect(s.complete).toBe(true);
    const team = await teamTimeSummary(w.boss.actor, { weekOf: daysAgo(1) });
    expect(team.dates).toHaveLength(7);
    expect(team.employees[0].total.durationMinutes).toBe(20);
  });

  it("are partial at timesheets All when projects.view hides projects", async () => {
    const { projectId: hidden } = await makeProject(w.boss.actor);
    await recordTime(w.boss.actor, hidden, { minutes: 10 });
    await recordTime(worker.actor, w.projectId, { minutes: 20 });
    const lead = await teamMember(
      w.projectId,
      [["projects.view", "assigned"], ...timeAt("all")],
      "Lead All Time",
    );
    const s = await employeeTimeSummary(lead.actor, {
      from: daysAgo(7),
      to: today(),
    });
    expect(s.total.durationMinutes).toBe(20);
    expect(s.complete).toBe(false);
    const team = await teamTimeSummary(lead.actor, { weekOf: daysAgo(1) });
    expect(team.complete).toBe(false);
    expect((await dashboardTimeSummary(lead.actor)).team?.complete).toBe(false);
  });

  it("dashboard: my today and week; team only beyond Own scope", async () => {
    await recordTime(worker.actor, w.projectId, {
      minutes: 20,
      workDate: today(),
    });
    const mine = await dashboardTimeSummary(worker.actor);
    expect(mine.myToday.durationMinutes).toBe(20);
    expect(mine.team).toBeNull();
    const boss = await dashboardTimeSummary(w.boss.actor);
    expect(boss.team?.total.durationMinutes).toBe(20);
  });
});

describe("Finance interface", () => {
  it("returns minutes only, needs All scope and billing Read, and pages by keyset", async () => {
    for (let i = 0; i < 3; i += 1) {
      await recordTime(worker.actor, w.projectId, {
        minutes: 10 + i,
        workDate: daysAgo(i + 1),
      });
    }
    const page = await timeQuantitiesForFinance(w.boss.actor, {
      from: daysAgo(30),
      to: today(),
    });
    expect(page.rows).toHaveLength(3);
    for (const r of page.rows) {
      expect(Object.keys(r).sort()).toEqual([
        "billableMinutes",
        "durationMinutes",
        "entryId",
        "nonBillableMinutes",
        "projectId",
        "taskId",
        "userId",
        "version",
        "workDate",
      ]);
    }
    expect(page.nextAfter).toBeNull();
    expect(page.complete).toBe(true);
    const after = await timeQuantitiesForFinance(w.boss.actor, {
      from: daysAgo(30),
      to: today(),
      after: [...page.rows].sort((a, b) => (a.entryId < b.entryId ? -1 : 1))[1]
        .entryId,
    });
    expect(after.rows).toHaveLength(1);

    expect(
      await errorCode(
        timeQuantitiesForFinance(worker.actor, {
          from: daysAgo(30),
          to: today(),
        }),
      ),
    ).toBe("FORBIDDEN");
    // Without billing Read: actual minutes only (developer costs never need
    // billing access); billable and non-billable are withheld.
    const noBilling = await employeeWith(
      [["projects.view", "all"], ...timeAt("all")],
      "No Billing Reports",
    );
    const plain = await timeQuantitiesForFinance(noBilling.actor, {
      from: daysAgo(30),
      to: today(),
    });
    expect(plain.rows).toHaveLength(3);
    for (const r of plain.rows) {
      expect(r.durationMinutes).toBeGreaterThan(0);
      expect(r.billableMinutes).toBeNull();
      expect(r.nonBillableMinutes).toBeNull();
    }
    // A range or a project is required; a project is read whole.
    expect(await errorCode(timeQuantitiesForFinance(w.boss.actor, {}))).toBe(
      "VALIDATION",
    );
    const whole = await timeQuantitiesForFinance(w.boss.actor, {
      projectId: w.projectId,
    });
    expect(whole.rows).toHaveLength(3);
    expect(whole.complete).toBe(true);
  });

  it("one visible project is complete without projects.view All; a hidden one is not", async () => {
    const lead = await employeeWith(
      [["projects.view", "assigned"], ...timeAt("all"), ...BILLING_READ],
      "Project Lead",
    );
    await onTeam(w.projectId, lead.user.id);
    await recordTime(worker.actor, w.projectId, { minutes: 15 });
    const { projectId: hidden } = await makeProject(w.boss.actor);
    await recordTime(w.boss.actor, hidden, { minutes: 10 });

    const mine = await timeQuantitiesForFinance(lead.actor, {
      projectId: w.projectId,
    });
    expect(mine.rows.map((r) => r.durationMinutes)).toEqual([15]);
    expect(mine.complete).toBe(true);

    const other = await timeQuantitiesForFinance(lead.actor, {
      projectId: hidden,
    });
    expect(other.rows).toEqual([]);
    expect(other.complete).toBe(false);

    const range = await timeQuantitiesForFinance(lead.actor, {
      from: daysAgo(30),
      to: today(),
    });
    expect(range.complete).toBe(false);
  });

  it("excludes projects outside projects.view, even at timesheets All", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await recordTime(w.boss.actor, p2, { minutes: 10 });
    const narrow = await employeeWith(
      [["projects.view", "own"], ...timeAt("all"), ...BILLING_READ],
      "Narrow Finance",
    );
    const r = await timeQuantitiesForFinance(narrow.actor, {
      from: daysAgo(30),
      to: today(),
    });
    expect(r.rows).toEqual([]);
    expect(r.complete).toBe(false);
  });

  it("billable minutes per project and day: whole or null, never partial", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    const day = daysAgo(1);
    for (const [minutes, billable] of [
      [60, 60],
      [30, 10],
    ]) {
      await recordTime(w.boss.actor, p2, { minutes, billable, workDate: day });
    }
    const gone = await recordTime(w.boss.actor, p2, { minutes: 15 });
    await voidEntry(w.boss.actor, {
      entryId: gone.entryId!,
      expectedVersion: 1,
      reason: "Synthetic",
    });
    expect(await billableMinutesForFinance(w.boss.actor, [p2])).toEqual([
      { projectId: p2, workDate: day, billableMinutes: 70 },
    ]);
    expect(await billableMinutesForFinance(w.boss.actor, [])).toEqual([]);

    const noBilling = await employeeWith(
      [["projects.view", "all"], ...timeAt("all")],
      "No Billing",
    );
    expect(financeTimeAccess(noBilling.actor)).toBe(true);
    expect(await billableMinutesForFinance(noBilling.actor, [p2])).toBeNull();

    const hidden = await employeeWith(
      [["projects.view", "own"], ...timeAt("all"), ...BILLING_READ],
      "Hidden Project",
    );
    expect(await billableMinutesForFinance(hidden.actor, [p2])).toBeNull();

    const own = await employeeWith(
      [["projects.view", "all"], ...timeAt("own"), ...BILLING_READ],
      "Own Time",
    );
    expect(financeTimeAccess(own.actor)).toBe(false);
    expect(await billableMinutesForFinance(own.actor, [p2])).toBeNull();
  });
});
