// Lifecycle rules of time entries (TS4, D6–D8): completed and cancelled
// projects and tasks accept late time and corrections (with warnings),
// archived projects are read-only, inactive employees keep their entries
// (editable and voidable, no new ones), task changes never alter entries,
// and a permission revoked after a request started is enforced under lock.
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { ENTRY_WARNINGS } from "@/server/modules/timesheets/constants";
import {
  getEntry,
  updateEntry,
  voidEntry,
} from "@/server/modules/timesheets/entry-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  archiveProject,
  cancelProject,
  completeProject,
  completeTask,
  deactivateRow,
  insertTask,
  moveTask,
} from "../../tasks/tests/helpers";
import {
  SELF_SERVICE,
  daysAgo,
  entryRow,
  recordTime,
  teamMember,
  timeWorld,
} from "./helpers";

let w: Awaited<ReturnType<typeof timeWorld>>;
let worker: Awaited<ReturnType<typeof teamMember>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await timeWorld();
  worker = await teamMember(w.projectId, SELF_SERVICE, "Worker");
});

afterEach(async () => {
  await releaseConnections();
});

/** Completes the project with a completion date in the past. */
async function completeOn(projectId: string, date: string) {
  await pool.query(
    `update project set status_id = s.id, status_category = s.category, completed_at = now(),
       actual_completion_date = $2::date, completed_by = project.owner_user_id,
       updated_by = project.owner_user_id, version = project.version + 1
     from project_status s where s.label = 'Completed' and project.id = $1`,
    [projectId, date],
  );
}

describe("completed and cancelled projects (D6)", () => {
  it("accept late time with a warning after the completion date, and corrections", async () => {
    const before = await recordTime(worker.actor, w.projectId, {
      workDate: daysAgo(6),
    });
    await completeOn(w.projectId, daysAgo(5));
    const late = await recordTime(worker.actor, w.projectId, {
      workDate: daysAgo(1),
    });
    expect(late.warnings).toContain(ENTRY_WARNINGS.afterProjectClosed);
    const inside = await recordTime(worker.actor, w.projectId, {
      workDate: daysAgo(7),
    });
    expect(inside.warnings).not.toContain(ENTRY_WARNINGS.afterProjectClosed);
    // A correction (duration: billing Edit) of a completed project.
    await updateEntry(w.boss.actor, {
      entryId: before.entryId,
      expectedVersion: 1,
      duration: 30,
    });
    expect((await entryRow(before.entryId)).durationMinutes).toBe(30);
  });

  it("a cancelled project accepts time", async () => {
    await cancelProject(pool, w.projectId);
    const r = await recordTime(worker.actor, w.projectId);
    expect(r.version).toBe(1);
  });

  it("an archived project is read-only; its entries stay readable", async () => {
    const r = await recordTime(worker.actor, w.projectId);
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(
        recordTime(worker.actor, w.projectId, { workDate: daysAgo(2) }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        updateEntry(worker.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          duration: 30,
        }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        voidEntry(worker.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          reason: "Synthetic",
        }),
      ),
    ).toBe("CONFLICT");
    const detail = await getEntry(worker.actor, r.entryId);
    expect(detail.allowed).toMatchObject({
      update: false,
      void: false,
      move: false,
      editBilling: false,
    });
  });
});

describe("tasks", () => {
  it("completed tasks accept time with a warning", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, t);
    const r = await recordTime(worker.actor, w.projectId, { taskId: t });
    expect(r.warnings).toContain(ENTRY_WARNINGS.taskClosed);
  });

  it("moving or reopening a task never changes its entries", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const r = await recordTime(worker.actor, w.projectId, { taskId: t });
    const snapshot = await entryRow(r.entryId);
    await moveTask(pool, t, parent);
    await completeTask(pool, t);
    expect(await entryRow(r.entryId)).toEqual(snapshot);
  });
});

describe("inactive employees (D8)", () => {
  it("keep their entries; managers may edit and void them; no new entries", async () => {
    const r = await recordTime(worker.actor, w.projectId, {
      workDate: daysAgo(3),
    });
    const r2 = await recordTime(worker.actor, w.projectId, {
      workDate: daysAgo(4),
    });
    await deactivateRow(pool, worker.user.id);
    await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      duration: 45,
    });
    // A date correction needs an assignment period covering the new date
    // (the worker joined today); being active is not required.
    expect(
      await errorCode(
        updateEntry(w.boss.actor, {
          entryId: r.entryId,
          expectedVersion: 2,
          workDate: daysAgo(5),
        }),
      ),
    ).toBe("CONFLICT");
    await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 2,
      workDate: daysAgo(0),
    });
    await voidEntry(w.boss.actor, {
      entryId: r2.entryId,
      expectedVersion: 1,
      reason: "Synthetic",
    });
    expect(await entryRow(r.entryId)).toMatchObject({
      durationMinutes: 45,
      workDate: daysAgo(0),
    });
    expect(
      await errorCode(
        recordTime(w.boss.actor, w.projectId, {
          employeeUserId: worker.user.id,
        }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("permission revocation", () => {
  it("a revoked permission is enforced under lock, even for an actor loaded before", async () => {
    const stale = worker.actor;
    await pool.query(
      "delete from role_permission where role_id = $1 and permission_key = 'timesheets.create'",
      [worker.roleId],
    );
    expect(await errorCode(recordTime(stale, w.projectId))).not.toBe("OK");
    expect(
      await errorCode(recordTime(await actorOf(worker.user.id), w.projectId)),
    ).not.toBe("OK");
  });
});
