// Concurrency of time entries (TS4): races are deterministic — the second
// transaction must block on a lock held by the first (waitUntilBlocked,
// never a sleep) — and include commits, so deferred checks count. No race
// may end in a deadlock (40P01). Service-level races run the real services
// in parallel and check the outcome. Synthetic data only.
//
// Known, documented deadlock scenarios (DATABASE.md "Timesheets lock
// order"); each ends with one side rolled back whole, reported as a
// retryable conflict:
// - a self-service write by employee X racing X's own deactivation
//   (reproduced below: "documented deadlock");
// - an entry moved between two tasks racing a bulk task change whose first
//   pass holds a higher-id parent task FOR UPDATE (same mapping, not
//   reproduced).
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { TIME_DB_MESSAGES as M } from "@/server/modules/timesheets/constants";
import {
  moveEntry,
  updateEntry,
} from "@/server/modules/timesheets/entry-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  openConnection,
  pgErrorOf,
  releaseConnections,
  waitUntilBlocked,
} from "@/test/locks";
import { rethrowTimeError } from "../errors";
import {
  archiveProject,
  cancelProject,
  cancelTask,
  completeProject,
  deactivateRow,
  expectDbError,
  expectNoDeadlock,
  insertTask,
  race,
  removeFromTeamSql,
  tx,
} from "../../tasks/tests/helpers";
import {
  SELF_SERVICE,
  countEntries,
  daysAgo,
  dhaka,
  entryRow,
  insertEntry,
  insertSessionsEntry,
  makeProject,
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
  worker = await teamMember(w.projectId, SELF_SERVICE, "Racer");
});

afterEach(async () => {
  await releaseConnections();
});

describe("database races", () => {
  it("team removal vs creation: the entry waits and sees the removal", async () => {
    // The worker joined today, so yesterday is covered only while they are
    // a current member.
    const r = await race(
      (c) => removeFromTeamSql(c, w.projectId, worker.user.id, w.boss.user.id),
      (c) =>
        insertEntry(c, {
          userId: worker.user.id,
          projectId: w.projectId,
          workDate: daysAgo(1),
        }),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.notEligible);
  });

  it("deactivation vs creation: the entry waits and sees the inactive employee", async () => {
    const r = await race(
      (c) => deactivateRow(c, worker.user.id),
      (c) => insertEntry(c, { userId: worker.user.id, projectId: w.projectId }),
    );
    expectNoDeadlock(r);
    expectDbError(r.second, "23514", M.inactiveEmployee);
  });

  it("project archive vs creation and vs edit", async () => {
    const id = await insertEntry(pool, {
      userId: worker.user.id,
      projectId: w.projectId,
      workDate: daysAgo(2),
    });
    // Only a completed or cancelled project can be archived (Projects
    // rule); completed projects still accept time, so the race below is
    // archive vs a write that would otherwise succeed.
    await completeProject(pool, w.projectId);
    const create = await race(
      (c) => archiveProject(c, w.projectId),
      (c) => insertEntry(c, { userId: worker.user.id, projectId: w.projectId }),
    );
    expectNoDeadlock(create);
    expect(create.first).toBeNull();
    expectDbError(create.second, "42501", M.archivedProject);
    await pool.query(
      "update project set archived_at = null, archived_by = null, version = version + 1 where id = $1",
      [w.projectId],
    );
    const edit = await race(
      (c) => archiveProject(c, w.projectId),
      (c) =>
        c.query(
          "update time_entry set description = 'late', version = version + 1 where id = $1",
          [id],
        ),
    );
    expectNoDeadlock(edit);
    expect(edit.first).toBeNull();
    expectDbError(edit.second, "42501", M.archivedProject);
  });

  it("documented deadlock: an own write vs that employee's deactivation rolls one side back whole, reported as retryable", async () => {
    // The write holds X's employee row (lockActor) and then needs the
    // project; the deactivation holds the project and then needs X's row.
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await a.client.query(
      "select 1 from employee where user_id = $1 for share",
      [worker.user.id],
    );
    await b.client.query("BEGIN");
    await b.client.query("select 1 from project where id = $1 for update", [
      w.projectId,
    ]);
    const write = pgErrorOf(
      (async () => {
        await insertEntry(a.client, {
          userId: worker.user.id,
          projectId: w.projectId,
        });
        await a.client.query("COMMIT");
      })(),
    );
    await waitUntilBlocked(a.pid);
    const deactivate = pgErrorOf(
      (async () => {
        await deactivateRow(b.client, worker.user.id);
        await b.client.query("COMMIT");
      })(),
    );
    const [writeErr, deactivateErr] = await Promise.all([write, deactivate]);
    if (writeErr) await a.client.query("ROLLBACK").catch(() => {});
    if (deactivateErr) await b.client.query("ROLLBACK").catch(() => {});
    // Exactly one side is the deadlock victim; the other commits.
    expect([writeErr?.code, deactivateErr?.code].sort()).toEqual([
      "40P01",
      undefined,
    ]);
    const { rows } = await pool.query<{ status: string }>(
      "select status from employee where user_id = $1",
      [worker.user.id],
    );
    if (writeErr) {
      expect(await countEntries()).toBe(0);
      expect(rows[0].status).toBe("inactive");
    } else {
      expect(await countEntries()).toBe(1);
      expect(rows[0].status).toBe("active");
    }
    // The services report the victim as a retryable conflict.
    let mapped: unknown;
    try {
      rethrowTimeError(writeErr ?? deactivateErr);
    } catch (e) {
      mapped = e;
    }
    expect(mapped).toMatchObject({
      code: "CONFLICT",
      message: "Another change happened at the same time. Please try again.",
    });
  });

  it("project cancellation vs creation: late time is still accepted", async () => {
    const r = await race(
      (c) => cancelProject(c, w.projectId),
      (c) => insertEntry(c, { userId: worker.user.id, projectId: w.projectId }),
    );
    expectNoDeadlock(r);
    expect(r).toEqual({ first: null, second: null });
  });

  it("void vs session replacement: the session waits and sees the void", async () => {
    let id = "";
    await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker.user.id,
        projectId: w.projectId,
        workDate: daysAgo(2),
        sessions: [[dhaka(daysAgo(2), "09:00"), dhaka(daysAgo(2), "10:00")]],
      });
    });
    const r = await race(
      (c) =>
        c.query(
          `update time_entry set voided_at = now(), voided_by = $2, void_reason = 'Synthetic', version = version + 1
            where id = $1`,
          [id, w.boss.user.id],
        ),
      async (c) => {
        await c.query(
          "update time_entry_session set superseded_at = now(), superseded_by = $2 where time_entry_id = $1",
          [id, w.boss.user.id],
        );
      },
    );
    expectNoDeadlock(r);
    expectDbError(r.second, "42501", M.sessionVoided);
  });

  it("concurrent session additions to one entry are serialised; the overlap is refused", async () => {
    let id = "";
    const d = daysAgo(2);
    await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker.user.id,
        projectId: w.projectId,
        workDate: d,
        sessions: [[dhaka(d, "09:00"), dhaka(d, "10:00")]],
      });
    });
    const add =
      (start: string, end: string) =>
      async (c: Parameters<Parameters<typeof tx>[0]>[0]) => {
        await c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
         values ($1, $2, $3, $4, $2)`,
          [id, worker.user.id, dhaka(d, start), dhaka(d, end)],
        );
        await c.query(
          `update time_entry set sessions_minutes = sessions_minutes + 60, duration_minutes = duration_minutes + 60,
           billable_minutes = billable_minutes + 60, version = version + 1 where id = $1`,
          [id],
        );
      };
    const r = await race(add("10:00", "11:00"), add("10:30", "11:30"));
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.sessionOverlap);
    expect((await entryRow(id)).sessionsMinutes).toBe(120);
  });

  it("task cancellation and an entry on that task never deadlock (the warning does not block)", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const [a, b] = await Promise.all([
      tx((c) => cancelTask(c, t)),
      tx((c) =>
        insertEntry(c, {
          userId: worker.user.id,
          projectId: w.projectId,
          taskId: t,
        }),
      ),
    ]);
    expect(a?.code).not.toBe("40P01");
    expect(b).toBeNull();
  });

  it("a failed transaction leaves nothing behind", async () => {
    const err = await tx(async (c) => {
      await insertEntry(c, { userId: worker.user.id, projectId: w.projectId });
      await insertEntry(c, {
        userId: worker.user.id,
        projectId: w.projectId,
        workDate: daysAgo(-1),
      });
    });
    expectDbError(err, "23514", M.futureDate);
    expect(await countEntries()).toBe(0);
  });
});

describe("service races", () => {
  it("two edits of the same version: one wins, the other is a conflict", async () => {
    const r = await recordTime(worker.actor, w.projectId, { minutes: 60 });
    const results = await Promise.allSettled([
      updateEntry(worker.actor, {
        entryId: r.entryId,
        expectedVersion: 1,
        description: "Synthetic edit",
      }),
      updateEntry(w.boss.actor, {
        entryId: r.entryId,
        expectedVersion: 1,
        duration: 45,
      }),
    ]);
    const ok = results.filter((x) => x.status === "fulfilled");
    const failed = results.filter(
      (x): x is PromiseRejectedResult => x.status === "rejected",
    );
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toMatchObject({ code: "CONFLICT" });
    expect((await entryRow(r.entryId)).version).toBe(2);
  });

  it("two concurrent moves of one entry create one replacement", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    const { projectId: p3 } = await makeProject(w.boss.actor);
    for (const p of [p2, p3]) {
      await pool.query(
        "insert into project_assignment (project_id, user_id) values ($1, $2)",
        [p, worker.user.id],
      );
    }
    const r = await recordTime(worker.actor, w.projectId);
    const move = (target: string) =>
      moveEntry(w.boss.actor, {
        entryId: r.entryId,
        expectedVersion: 1,
        requestId: randomUUID(),
        targetProjectId: target,
      });
    const results = await Promise.allSettled([move(p2), move(p3)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await countEntries()).toBe(2);
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from time_entry where voided_at is null",
    );
    expect(rows[0].n).toBe(1);
    expect(await errorCode(move(p2))).toBe("CONFLICT");
  });
});
