// Project lifecycle and tasks (T8, D8, C5): completing a project is refused
// while open tasks or open milestones remain; cancelling needs the counts
// the user confirmed and then cancels the open work in the same
// transaction; closed projects keep tasks and milestones read-only and
// reopening makes them editable again (without reopening them). Synthetic
// data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { changeMilestoneStatus } from "@/server/modules/tasks/milestone-service";
import {
  PROJECT_CANCEL_CONFIRM_MESSAGE,
  PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
  PROJECT_COMPLETE_OPEN_WORK_MESSAGE,
} from "@/server/modules/tasks/lifecycle-service";
import { updateTask } from "@/server/modules/tasks/task-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { moveTo, projectRow } from "../../projects/tests/helpers";
import {
  cancelTask,
  completeTask,
  insertMilestone,
  insertTask,
  setMilestoneStatus,
} from "./helpers";
import { auditOf, milestoneOf, serviceWorld, taskOf } from "./service-helpers";

let w: Awaited<ReturnType<typeof serviceWorld>>;

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const err = e as {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };
    return { code: err.code, message: err.message, details: err.details };
  }
  throw new Error("Expected a refusal");
}

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("completing a project", () => {
  it("is refused while an open or on-hold task or an open milestone remains", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id, {
      status: "Blocked",
    });
    const m = await insertMilestone(pool, w.projectId);
    const err = await refusal(
      moveTo(w.boss.actor, w.projectId, "Completed", {
        completionDate: "2026-12-01",
      }),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_COMPLETE_OPEN_WORK_MESSAGE,
    });
    expect(err.details).toMatchObject({ openTasks: 1, openMilestones: 1 });
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");

    await completeTask(pool, t);
    await setMilestoneStatus(pool, m, "completed");
    await moveTo(w.boss.actor, w.projectId, "Completed", {
      completionDate: "2026-12-01",
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("completed");
  });
});

describe("cancelling a project with open work", () => {
  it("without confirmation: refused, counts returned, nothing changed", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);
    const before = await projectRow(w.projectId);
    const err = await refusal(moveTo(w.boss.actor, w.projectId, "Cancelled"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_CONFIRM_MESSAGE,
    });
    expect(err.details).toMatchObject({
      openTasks: 1,
      openMilestones: 1,
      needsConfirmation: true,
    });
    expect((await projectRow(w.projectId)).version).toBe(before.version);
    expect((await taskOf(t)).statusCategory).toBe("open");
    expect((await milestoneOf(m)).status).toBe("open");
  });

  it("with stale counts: refused with the current counts", async () => {
    await insertTask(pool, w.projectId, w.boss.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id);
    const err = await refusal(
      moveTo(w.boss.actor, w.projectId, "Cancelled", {
        confirmedOpenTasks: 1,
        confirmedOpenMilestones: 0,
      }),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
    });
    expect(err.details).toMatchObject({ openTasks: 2, openMilestones: 0 });
    expect((await projectRow(w.projectId)).statusCategory).toBe("open");
  });

  it("confirmed: cancels only open tasks and milestones, in one transaction, with audit", async () => {
    const open = await insertTask(pool, w.projectId, w.boss.user.id);
    const held = await insertTask(pool, w.projectId, w.boss.user.id, {
      status: "Blocked",
    });
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, done);
    const gone = await insertTask(pool, w.projectId, w.boss.user.id);
    await cancelTask(pool, gone);
    const m1 = await insertMilestone(pool, w.projectId);
    const m2 = await insertMilestone(pool, w.projectId);
    await setMilestoneStatus(pool, m2, "completed");

    await moveTo(w.boss.actor, w.projectId, "Cancelled", {
      confirmedOpenTasks: 2,
      confirmedOpenMilestones: 1,
    });
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
    for (const id of [open, held]) {
      expect((await taskOf(id)).statusCategory).toBe("cancelled");
      expect((await auditOf("task", id)).at(-1)?.after).toMatchObject({
        cause: "project_cancelled",
      });
    }
    expect((await taskOf(done)).statusCategory).toBe("completed");
    expect(await auditOf("task", done)).toEqual([]);
    expect((await milestoneOf(m1)).status).toBe("cancelled");
    expect((await milestoneOf(m2)).status).toBe("completed");
    const pa = (await auditOf("project", w.projectId)).at(-1);
    expect(pa?.action).toBe("project.cancelled");
    expect(pa?.after).toMatchObject({
      cancelledTasks: 2,
      cancelledMilestones: 1,
    });
  });

  it("without open work needs no confirmation", async () => {
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, done);
    await moveTo(w.boss.actor, w.projectId, "Cancelled");
    expect((await projectRow(w.projectId)).statusCategory).toBe("cancelled");
  });
});

describe("closed and reopened projects", () => {
  it("keeps tasks and milestones read-only while closed; reopening makes them editable", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const m = await insertMilestone(pool, w.projectId);
    await moveTo(w.boss.actor, w.projectId, "Cancelled", {
      confirmedOpenTasks: 1,
      confirmedOpenMilestones: 1,
    });

    const task = await taskOf(t);
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: t,
          expectedVersion: task.version,
          name: "Renamed",
        }),
      ),
    ).toBe("CONFLICT");
    const ms = await milestoneOf(m);
    expect(
      await errorCode(
        changeMilestoneStatus(w.boss.actor, {
          milestoneId: m,
          expectedVersion: ms.version,
          status: "open",
        }),
      ),
    ).toBe("CONFLICT");

    await moveTo(w.boss.actor, w.projectId, "In Progress");
    // Reopening the project does not reopen its tasks or milestones.
    expect((await taskOf(t)).statusCategory).toBe("cancelled");
    expect((await milestoneOf(m)).status).toBe("cancelled");
    const again = await taskOf(t);
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: t,
          expectedVersion: again.version,
          name: "Renamed",
        }),
      ),
    ).toBe("OK");
  });
});
