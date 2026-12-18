// Time entry services (TS4): create, update, void, move, idempotency,
// eligibility, warnings and their privacy, Tasks disabled. Synthetic data.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { instantToCompanyLocal } from "@/lib/company-time";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { ENTRY_WARNINGS } from "@/server/modules/timesheets/constants";
import {
  DUPLICATE_MESSAGE,
  REQUEST_REUSED_MESSAGE,
  createEntry,
  entryWarnings,
  getEntry,
  listEntries,
  moveEntry,
  updateEntry,
  voidEntry,
} from "@/server/modules/timesheets/entry-service";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  cancelTask,
  deactivateRow,
  insertTask,
  removeFromTeamSql,
  tx,
} from "../../tasks/tests/helpers";
import { auditOf, blob } from "../../tasks/tests/service-helpers";
import {
  SELF_SERVICE,
  countEntries,
  currentSessionRows,
  daysAgo,
  employeeWith,
  entryRow,
  makeProject,
  recordSessions,
  recordTime,
  teamMember,
  timeAt,
  timeWorld,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof timeWorld>>;
let worker: Awaited<ReturnType<typeof teamMember>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await timeWorld();
  worker = await teamMember(w.projectId, SELF_SERVICE, "Time Worker");
});

afterEach(async () => {
  await releaseConnections();
});

describe("create", () => {
  it("records a duration entry, billable by default, and audits it without the note", async () => {
    const r = await recordTime(worker.actor, w.projectId, {
      minutes: 75,
      description: "Synthetic secret note",
    });
    expect(r).toMatchObject({ version: 1, replayed: false });
    const row = await entryRow(r.entryId);
    expect(row).toMatchObject({
      userId: worker.user.id,
      mode: "duration",
      enteredMinutes: 75,
      durationMinutes: 75,
      billableMinutes: 75,
      nonBillableMinutes: 0,
      createdBy: worker.user.id,
    });
    const audit = await auditOf("time_entry", r.entryId);
    expect(audit.map((a) => a.action)).toEqual(["time_entry.created"]);
    expect(blob(audit)).not.toContain("Synthetic secret note");
    expect(audit[0].after).toMatchObject({
      descriptionChanged: true,
      durationMinutes: 75,
    });
  });

  it("parses typed durations exactly (1.25 = 75, 1:30 = 90) and refuses inexact decimals", async () => {
    const a = await createEntry(worker.actor, {
      requestId: randomUUID(),
      projectId: w.projectId,
      workDate: daysAgo(1),
      mode: "duration",
      duration: "1.25",
    });
    expect((await entryRow(a.entryId)).durationMinutes).toBe(75);
    const b = await createEntry(worker.actor, {
      requestId: randomUUID(),
      projectId: w.projectId,
      workDate: daysAgo(2),
      mode: "duration",
      duration: "1:30",
    });
    expect((await entryRow(b.entryId)).durationMinutes).toBe(90);
    for (const duration of ["0.01", "0", "24:01", "-1"]) {
      expect(
        await errorCode(
          createEntry(worker.actor, {
            requestId: randomUUID(),
            projectId: w.projectId,
            workDate: daysAgo(3),
            mode: "duration",
            duration,
          }),
        ),
        duration,
      ).toBe("VALIDATION");
    }
  });

  it("records sessions: 09:00–11:30 and an overnight 22:00–02:00 make 390 minutes", async () => {
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [
        { start: "09:00", end: "11:30" },
        { start: "22:00", end: "02:00" },
      ],
      { workDate: daysAgo(3) },
    );
    const row = await entryRow(r.entryId);
    expect(row).toMatchObject({
      mode: "sessions",
      sessionsMinutes: 390,
      durationMinutes: 390,
    });
    const detail = await getEntry(worker.actor, r.entryId);
    expect(detail.sessions.map((s) => [s.minutes, s.endsNextDay])).toEqual([
      [150, false],
      [240, true],
    ]);
  });

  it("refuses equal start and end unless a full day is chosen", async () => {
    expect(
      await errorCode(
        recordSessions(
          worker.actor,
          w.projectId,
          [{ start: "09:00", end: "09:00" }],
          {
            workDate: daysAgo(2),
          },
        ),
      ),
    ).toBe("VALIDATION");
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "00:00", end: "00:00", fullDay: true }],
      { workDate: daysAgo(4) },
    );
    expect((await entryRow(r.entryId)).durationMinutes).toBe(1440);
  });

  it("an override replaces the session total and needs a reason", async () => {
    const base = {
      projectId: w.projectId,
      workDate: daysAgo(2),
      mode: "sessions" as const,
      sessions: [{ start: "09:00", end: "11:00" }],
    };
    expect(
      await errorCode(
        createEntry(worker.actor, {
          ...base,
          requestId: randomUUID(),
          overrideMinutes: 90,
        }),
      ),
    ).toBe("VALIDATION");
    const r = await createEntry(worker.actor, {
      ...base,
      requestId: randomUUID(),
      overrideMinutes: 90,
      overrideReason: "Synthetic: break not logged",
    });
    expect(await entryRow(r.entryId)).toMatchObject({
      sessionsMinutes: 120,
      overrideMinutes: 90,
      durationMinutes: 90,
    });
  });

  it("refuses future dates", async () => {
    expect(
      await errorCode(
        recordTime(worker.actor, w.projectId, { workDate: daysAgo(-1) }),
      ),
    ).toBe("VALIDATION");
  });

  it("sessions may end in the current minute, never later (the database rule)", async () => {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const at = (ms: number) => instantToCompanyLocal(new Date(ms));
    // Starts a minute before the earlier of its end and the current minute;
    // near midnight the session runs overnight from the previous date.
    const sessionEnding = (endMs: number) => {
      const start = at(Math.min(endMs, minute) - 60_000);
      return recordSessions(
        worker.actor,
        w.projectId,
        [{ start: start.time, end: at(endMs).time }],
        { workDate: start.date },
      );
    };
    expect((await sessionEnding(minute)).replayed).toBe(false);
    expect((await sessionEnding(minute - 3_600_000)).replayed).toBe(false);
    for (const ahead of [1, 5]) {
      expect(await errorCode(sessionEnding(minute + ahead * 60_000))).toBe(
        "VALIDATION",
      );
    }
    expect(await countEntries()).toBe(2);
  });

  it("Own scope records only the actor's own time", async () => {
    expect(
      await errorCode(
        recordTime(worker.actor, w.projectId, {
          employeeUserId: w.boss.user.id,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("refuses ineligible and inactive employees", async () => {
    const outsider = await employeeWith(SELF_SERVICE, "Outsider");
    expect(
      await errorCode(
        recordTime(w.boss.actor, w.projectId, {
          employeeUserId: outsider.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    await deactivateRow(pool, worker.user.id);
    expect(
      await errorCode(
        recordTime(w.boss.actor, w.projectId, {
          employeeUserId: worker.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await countEntries()).toBe(0);
  });

  it("refuses a project the actor cannot see, with not-found", async () => {
    const { projectId: hidden } = await makeProject(w.boss.actor);
    expect(await errorCode(recordTime(worker.actor, hidden))).toBe("NOT_FOUND");
  });
});

describe("idempotency", () => {
  it("replays the same request and refuses a reused id with different input", async () => {
    const requestId = randomUUID();
    const first = await recordTime(worker.actor, w.projectId, {
      requestId,
      minutes: 60,
    });
    const again = await recordTime(worker.actor, w.projectId, {
      requestId,
      minutes: 60,
    });
    expect(again).toMatchObject({ entryId: first.entryId, replayed: true });
    expect(await countEntries()).toBe(1);
    const reused = recordTime(worker.actor, w.projectId, {
      requestId,
      minutes: 61,
    });
    await expect(reused).rejects.toMatchObject({
      code: "CONFLICT",
      message: REQUEST_REUSED_MESSAGE,
    });
    expect(await countEntries()).toBe(1);
  });

  it("request ids are per creator", async () => {
    const requestId = randomUUID();
    await recordTime(worker.actor, w.projectId, { requestId });
    const other = await teamMember(w.projectId, SELF_SERVICE, "Other Worker");
    const r = await recordTime(other.actor, w.projectId, { requestId });
    expect(r.replayed).toBe(false);
    expect(await countEntries()).toBe(2);
  });

  it("concurrent identical submissions create one entry", async () => {
    const requestId = randomUUID();
    const [a, b] = await Promise.all([
      recordTime(worker.actor, w.projectId, { requestId }),
      recordTime(worker.actor, w.projectId, { requestId }),
    ]);
    expect(a.entryId).toBe(b.entryId);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(await countEntries()).toBe(1);
  });

  it("a replay reveals nothing once the entry is out of the actor's scope", async () => {
    // A lead (Assigned) records for a teammate, then leaves the team: the
    // teammate's entry is no longer in the lead's scope.
    const lead = await teamMember(
      w.projectId,
      [["projects.view", "assigned"], ...timeAt("assigned")],
      "Lead",
    );
    const requestId = randomUUID();
    const r = await recordTime(lead.actor, w.projectId, {
      requestId,
      employeeUserId: worker.user.id,
    });
    expect(
      await tx((c) =>
        removeFromTeamSql(c, w.projectId, lead.user.id, w.boss.user.id),
      ),
    ).toBeNull();
    const replay = recordTime(lead.actor, w.projectId, {
      requestId,
      employeeUserId: worker.user.id,
    });
    await expect(replay).rejects.toMatchObject({ code: "CONFLICT" });
    await replay.catch((e: Error) =>
      expect(e.message).not.toContain(r.entryId),
    );
  });
});

describe("duplicates and warnings", () => {
  it("a duplicate needs confirmation; other warnings never block", async () => {
    await recordTime(worker.actor, w.projectId, {
      minutes: 60,
      workDate: daysAgo(1),
    });
    const dup = recordTime(worker.actor, w.projectId, {
      minutes: 60,
      workDate: daysAgo(1),
      confirmDuplicate: false,
    });
    await expect(dup).rejects.toMatchObject({
      code: "CONFLICT",
      message: DUPLICATE_MESSAGE,
    });
    const ok = await recordTime(worker.actor, w.projectId, {
      minutes: 60,
      workDate: daysAgo(1),
      confirmDuplicate: true,
    });
    expect(ok.warnings).toContain(ENTRY_WARNINGS.duplicate);
    const big = await recordTime(worker.actor, w.projectId, {
      minutes: 1400,
      workDate: daysAgo(1),
    });
    expect(big.warnings).toContain(ENTRY_WARNINGS.dailyOver24h);
  });

  it("warns about overlapping sessions and closed tasks", async () => {
    await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "09:00", end: "11:00" }],
      {
        workDate: daysAgo(2),
      },
    );
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await cancelTask(pool, t);
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "10:00", end: "12:00" }],
      {
        workDate: daysAgo(2),
        taskId: t,
      },
    );
    expect(r.warnings).toEqual(
      expect.arrayContaining([
        ENTRY_WARNINGS.overlap,
        ENTRY_WARNINGS.taskClosed,
      ]),
    );
  });

  it("warnings never count entries outside the actor's scope", async () => {
    // A lead (create/view Assigned) of project 1 records for a teammate who
    // also worked 23 hours in project 2, which the lead cannot see.
    const lead = await teamMember(
      w.projectId,
      [["projects.view", "assigned"], ...timeAt("assigned")],
      "Lead",
    );
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, worker.user.id],
    );
    await recordTime(worker.actor, p2, { minutes: 1380, workDate: daysAgo(1) });
    const r = await recordTime(lead.actor, w.projectId, {
      employeeUserId: worker.user.id,
      minutes: 120,
      workDate: daysAgo(1),
    });
    expect(r.warnings).not.toContain(ENTRY_WARNINGS.dailyOver24h);
    const preview = await entryWarnings(lead.actor, {
      projectId: w.projectId,
      employeeUserId: worker.user.id,
      workDate: daysAgo(1),
      durationMinutes: 120,
    });
    expect(preview).not.toContain(ENTRY_WARNINGS.dailyOver24h);
    // The boss (All) sees both projects and gets the warning.
    const boss = await entryWarnings(w.boss.actor, {
      projectId: w.projectId,
      employeeUserId: worker.user.id,
      workDate: daysAgo(1),
      durationMinutes: 120,
    });
    expect(boss).toContain(ENTRY_WARNINGS.dailyOver24h);
  });
});

describe("update", () => {
  it("changes the duration with optimistic versions", async () => {
    const r = await recordTime(worker.actor, w.projectId, { minutes: 60 });
    // Changing a duration needs billing Edit (billing.test.ts).
    const u = await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      duration: 90,
    });
    expect(u.version).toBe(2);
    expect(await entryRow(r.entryId)).toMatchObject({
      durationMinutes: 90,
      billableMinutes: 90,
    });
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
        updateEntry(worker.actor, { entryId: r.entryId, expectedVersion: 2 }),
      ),
    ).toBe("VALIDATION");
  });

  it("replacing sessions supersedes the old ones and keeps them as history", async () => {
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "09:00", end: "10:00" }],
      {
        workDate: daysAgo(2),
      },
    );
    // Same 60 minutes: a correction without billing Edit is allowed.
    await updateEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      sessions: [{ start: "13:00", end: "14:00" }],
    });
    expect(await currentSessionRows(r.entryId)).toMatchObject([
      { minutes: 60 },
    ]);
    const detail = await getEntry(worker.actor, r.entryId);
    expect(detail.durationMinutes).toBe(60);
    expect(detail.sessions.map((s) => s.startedAt)).not.toEqual(
      detail.supersededSessions.map((s) => s.startedAt),
    );
    expect(detail.supersededSessions.map((s) => s.minutes)).toEqual([60]);
  });

  it("a date correction keeps the session clock times and re-checks eligibility", async () => {
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "09:00", end: "10:00" }],
      {
        workDate: daysAgo(2),
      },
    );
    await updateEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      workDate: daysAgo(3),
    });
    const detail = await getEntry(worker.actor, r.entryId);
    expect(detail.workDate).toBe(daysAgo(3));
    expect(detail.sessions).toHaveLength(1);
    expect(detail.sessions[0].minutes).toBe(60);
  });

  it("switching to duration mode supersedes the sessions", async () => {
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "09:00", end: "10:00" }],
      {
        workDate: daysAgo(2),
      },
    );
    await updateEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      mode: "duration",
      duration: 60,
    });
    expect(await currentSessionRows(r.entryId)).toEqual([]);
    expect(await entryRow(r.entryId)).toMatchObject({
      mode: "duration",
      durationMinutes: 60,
    });
  });
});

describe("void and move", () => {
  it("voiding needs a reason, is final and hides the entry from lists and totals", async () => {
    const r = await recordTime(worker.actor, w.projectId, { minutes: 60 });
    expect(
      await errorCode(
        voidEntry(worker.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          reason: " ",
        }),
      ),
    ).toBe("VALIDATION");
    await voidEntry(worker.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      reason: "Synthetic void reason",
    });
    expect(
      await errorCode(
        updateEntry(worker.actor, {
          entryId: r.entryId,
          expectedVersion: 2,
          duration: 30,
        }),
      ),
    ).toBe("CONFLICT");
    const list = await listEntries(worker.actor, {});
    expect(list.rows).toEqual([]);
    expect(list.totals.durationMinutes).toBe(0);
    const withVoided = await listEntries(worker.actor, { voided: "only" });
    expect(withVoided.rows.map((x) => x.id)).toEqual([r.entryId]);
    expect(blob(await auditOf("time_entry", r.entryId))).not.toContain(
      "Synthetic void reason",
    );
  });

  it("moves an entry to another project in one transaction, copying everything", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, worker.user.id],
    );
    const r = await recordSessions(
      worker.actor,
      w.projectId,
      [{ start: "09:00", end: "10:30" }],
      {
        workDate: daysAgo(2),
      },
    );
    await updateEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 1,
      billableMinutes: 30,
    });
    const moved = await moveEntry(w.boss.actor, {
      entryId: r.entryId,
      expectedVersion: 2,
      requestId: randomUUID(),
      targetProjectId: p2,
    });
    const oldRow = await entryRow(r.entryId);
    const newRow = await entryRow(moved.entryId);
    expect(oldRow).toMatchObject({ replacedByEntryId: moved.entryId });
    expect(oldRow.voidedAt).not.toBeNull();
    expect(newRow).toMatchObject({
      projectId: p2,
      userId: worker.user.id,
      workDate: daysAgo(2),
      mode: "sessions",
      durationMinutes: 90,
      billableMinutes: 30,
    });
    expect(
      (await currentSessionRows(moved.entryId)).map((s) => s.minutes),
    ).toEqual([90]);
    expect((await getEntry(w.boss.actor, moved.entryId)).replacesEntryId).toBe(
      r.entryId,
    );
  });

  it("a failed move changes nothing", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor); // worker is not on its team
    const r = await recordTime(worker.actor, w.projectId);
    expect(
      await errorCode(
        moveEntry(w.boss.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          requestId: randomUUID(),
          targetProjectId: p2,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await entryRow(r.entryId)).voidedAt).toBeNull();
    expect(await countEntries()).toBe(1);
    expect(
      await errorCode(
        moveEntry(w.boss.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          requestId: randomUUID(),
          targetProjectId: w.projectId,
        }),
      ),
    ).toBe("VALIDATION");
  });

  it("a move needs void on the entry and create in the target", async () => {
    const { projectId: p2 } = await makeProject(w.boss.actor);
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [p2, worker.user.id],
    );
    const r = await recordTime(worker.actor, w.projectId);
    const noVoid = await teamMember(
      w.projectId,
      [
        ["projects.view", "all"],
        ["timesheets.view", "all"],
        ["timesheets.create", "all"],
      ],
      "No Void",
    );
    expect(
      await errorCode(
        moveEntry(noVoid.actor, {
          entryId: r.entryId,
          expectedVersion: 1,
          requestId: randomUUID(),
          targetProjectId: p2,
        }),
      ),
    ).not.toBe("OK");
    expect((await entryRow(r.entryId)).voidedAt).toBeNull();
  });
});

describe("Tasks disabled", () => {
  it("keeps entries visible and counted, shows tasks as restricted and refuses task changes", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const r = await recordTime(worker.actor, w.projectId, {
      taskId: t,
      minutes: 30,
    });
    await recordTime(worker.actor, w.projectId, {
      minutes: 15,
      workDate: daysAgo(2),
    });
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: false });
    const me = await actorOf(worker.user.id);
    const list = await listEntries(me, {});
    expect(list.totals.durationMinutes).toBe(45);
    const row = list.rows.find((x) => x.id === r.entryId)!;
    expect(row.task).toBeNull();
    expect(row.taskRestricted).toBe(true);
    expect(blob(list)).not.toContain(t);
    expect(await errorCode(listEntries(me, { taskId: t }))).toBe("NOT_FOUND");
    expect(
      await errorCode(
        updateEntry(me, {
          entryId: r.entryId,
          expectedVersion: 1,
          taskId: null,
        }),
      ),
    ).toBe("NOT_FOUND");
    // Other fields can still be corrected; the task link is kept.
    await updateEntry(me, {
      entryId: r.entryId,
      expectedVersion: 1,
      description: "Synthetic fix",
    });
    expect((await entryRow(r.entryId)).taskId).toBe(t);
  });
});
