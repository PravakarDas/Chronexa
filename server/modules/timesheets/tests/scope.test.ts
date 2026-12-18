// Record scope of timesheets (D9) and the historical own-entry read
// exception: employees keep seeing their own entries after leaving a
// project, but the exception never grants a write, planned hours, billing
// settings or reports of that project, and never reveals the project's,
// task's or client's name, id or other details. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import {
  getBillingDefault,
  getPlannedHours,
} from "@/server/modules/timesheets/budget-service";
import {
  getEntry,
  listEntries,
  updateEntry,
  voidEntry,
} from "@/server/modules/timesheets/entry-service";
import {
  myWeeklyTime,
  projectTimeSummary,
} from "@/server/modules/timesheets/report-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { insertTask, removeFromTeamSql, tx } from "../../tasks/tests/helpers";
import { blob } from "../../tasks/tests/service-helpers";
import {
  SELF_SERVICE,
  daysAgo,
  employeeWith,
  makeProject,
  recordTime,
  teamMember,
  timeAt,
  timeWorld,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof timeWorld>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await timeWorld();
});

afterEach(async () => {
  await releaseConnections();
});

const ids = (l: { rows: { id: string }[] }) => l.rows.map((r) => r.id).sort();

describe("record scope", () => {
  it("Own sees only the employee's entries", async () => {
    const a = await teamMember(w.projectId, SELF_SERVICE, "A");
    const b = await teamMember(w.projectId, SELF_SERVICE, "B");
    const ea = await recordTime(a.actor, w.projectId);
    await recordTime(b.actor, w.projectId);
    expect(ids(await listEntries(a.actor, {}))).toEqual([ea.entryId]);
  });

  it("Assigned sees entries of projects owned or on the team, not other projects", async () => {
    const lead = await teamMember(
      w.projectId,
      [["projects.view", "assigned"], ...timeAt("assigned")],
      "Lead",
    );
    const mate = await teamMember(w.projectId, SELF_SERVICE, "Mate");
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, mate.user.id],
    );
    const inP1 = await recordTime(mate.actor, w.projectId);
    await recordTime(mate.actor, p2, { workDate: daysAgo(2) });
    expect(ids(await listEntries(lead.actor, {}))).toEqual([inP1.entryId]);
  });

  it("All is limited to projects inside projects.view (plus own entries)", async () => {
    const viewer = await employeeWith(
      [
        ["projects.view", "own"],
        ["timesheets.view", "all"],
      ],
      "Narrow Viewer",
    );
    await recordTime(w.boss.actor, w.projectId);
    expect((await listEntries(viewer.actor, {})).rows).toEqual([]);
  });

  it("disabling Timesheets or Projects blocks every time read", async () => {
    const me = await teamMember(w.projectId, SELF_SERVICE, "Me");
    await recordTime(me.actor, w.projectId);
    await setModuleEnabled(ctx.admin, {
      moduleKey: "timesheets",
      enabled: false,
    });
    expect(await errorCode(listEntries(await actorOf(me.user.id), {}))).toBe(
      "MODULE_DISABLED",
    );
    await setModuleEnabled(ctx.admin, {
      moduleKey: "timesheets",
      enabled: true,
    });
    await setModuleEnabled(ctx.admin, {
      moduleKey: "projects",
      enabled: false,
    });
    expect(await errorCode(listEntries(await actorOf(me.user.id), {}))).toBe(
      "MODULE_DISABLED",
    );
  });
});

describe("historical own-entry exception", () => {
  async function leaver() {
    const me = await teamMember(
      w.projectId,
      [
        ...SELF_SERVICE,
        ["timesheets.plan_hours", null],
        ["timesheets.view_reports", null],
        ["timesheets.fields.billing.edit", null],
        ["timesheets.fields.client_hours.edit", null],
      ],
      "Leaver",
    );
    const t = await insertTask(pool, w.projectId, w.boss.user.id, {
      name: "Synthetic Hidden Task",
    });
    const e = await recordTime(me.actor, w.projectId, {
      taskId: t,
      minutes: 50,
    });
    expect(
      await tx((c) =>
        removeFromTeamSql(c, w.projectId, me.user.id, w.boss.user.id),
      ),
    ).toBeNull();
    return { me: await actorOf(me.user.id), entryId: e.entryId, taskId: t };
  }

  it("keeps the entry readable without any project, task or client detail", async () => {
    const { me, entryId, taskId } = await leaver();
    const list = await listEntries(me, {});
    expect(ids(list)).toEqual([entryId]);
    expect(list.totals.durationMinutes).toBe(50);
    const row = list.rows[0];
    expect(row).toMatchObject({
      project: null,
      projectRestricted: true,
      client: null,
      task: null,
      taskRestricted: true,
    });
    const detail = await getEntry(me, entryId);
    expect(detail.allowed).toEqual({
      update: false,
      void: false,
      move: false,
      editBilling: false,
      viewActivity: false,
    });
    const text = blob({ list, detail });
    for (const secret of [
      w.projectId,
      w.clientId,
      taskId,
      "Synthetic Project",
      "Synthetic Client",
      "Synthetic Hidden Task",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("never grants writes, planned hours, billing settings or project reports", async () => {
    const { me, entryId } = await leaver();
    expect(
      await errorCode(
        updateEntry(me, { entryId, expectedVersion: 1, description: "late" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        voidEntry(me, { entryId, expectedVersion: 1, reason: "Synthetic" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(getPlannedHours(me, { projectId: w.projectId })),
    ).toBe("NOT_FOUND");
    expect(await errorCode(getBillingDefault(me, w.projectId))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(projectTimeSummary(me, { projectId: w.projectId })),
    ).toBe("NOT_FOUND");
    expect(await errorCode(listEntries(me, { projectId: w.projectId }))).toBe(
      "NOT_FOUND",
    );
  });

  it("weekly time groups hidden projects as one restricted bucket", async () => {
    const { me } = await leaver();
    const week = await myWeeklyTime(me, { weekOf: daysAgo(1) });
    expect(week.projects).toEqual([
      expect.objectContaining({ project: null, durationMinutes: 50 }),
    ]);
    expect(blob(week)).not.toContain(w.projectId);
  });
});
