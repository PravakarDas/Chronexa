// Database rules of migration 0013 for time entries, work sessions,
// planned hours and billing defaults (direct SQL, the last line of
// defence): constraints, generated columns, guard triggers, the deferred
// session check, isolation, the timezone function and the migration text.
// Races are in concurrency.test.ts. Synthetic data only.
//
// Needs migration 0013 (generated statements plus the custom guard SQL
// appended below them) applied to the test database.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { DEFAULT_COMPANY_TIMEZONE } from "@/lib/company-time";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { pgErrorOf, releaseConnections } from "@/test/locks";
import { TIME_DB_MESSAGES as M } from "../constants";
import { TIME_GUARD_MESSAGES } from "../errors";
import {
  archiveProject,
  completeProject,
  deactivateRow,
  expectDbError,
  insertProject,
  insertTask,
  joinTeam,
  makeWorld,
  person,
  tx,
} from "../../tasks/tests/helpers";
import {
  daysAgo,
  dhaka,
  insertEntry,
  insertSessionsEntry,
  today,
} from "./helpers";

const MIGRATIONS = join(process.cwd(), "db/migrations");
const migrationFile = readdirSync(MIGRATIONS).find((f) =>
  /^0013_.*\.sql$/.test(f),
);
const MIGRATION = migrationFile
  ? readFileSync(join(MIGRATIONS, migrationFile), "utf8")
  : "";

let boss: string;
let clientId: string;
let projectId: string;
let worker: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  ({ boss, clientId } = await makeWorld());
  projectId = await insertProject(pool, clientId, boss);
  worker = await person("Time Worker");
  await joinTeam(pool, projectId, worker);
});

afterEach(async () => {
  await releaseConnections();
});

const q = (sql: string, params: unknown[] = []) =>
  pgErrorOf(pool.query(sql, params));

describe("migration 0013", () => {
  it("exists and raises every guard message the application translates", () => {
    expect(migrationFile, "generate 0013 first").toBeDefined();
    for (const message of Object.values(M)) {
      expect(MIGRATION.replaceAll("''", "'"), message).toContain(message);
    }
    for (const message of Object.keys(TIME_GUARD_MESSAGES)) {
      expect(Object.values(M)).toContain(message);
    }
  });

  it("never grants DELETE or TRUNCATE on time tables to the runtime role", () => {
    const grants = readFileSync(
      join(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    );
    const line = grants
      .split("\n")
      .find((l) => l.startsWith("GRANT") && l.includes('"time_entry"'));
    expect(line).toBe(
      'GRANT SELECT, INSERT, UPDATE ON TABLE "time_entry", "time_entry_session", "time_budget", "project_time_setting" TO chronexa_app;',
    );
  });

  it("the database company timezone equals the application default", async () => {
    const { rows } = await pool.query<{ tz: string }>(
      'select "chronexa_company_timezone"() as tz',
    );
    expect(rows[0].tz).toBe(DEFAULT_COMPANY_TIMEZONE);
  });
});

describe("time_entry constraints", () => {
  it("computes non-billable minutes", async () => {
    const id = await insertEntry(pool, {
      userId: worker,
      projectId,
      minutes: 90,
      billable: 30,
    });
    const { rows } = await pool.query(
      "select non_billable_minutes from time_entry where id = $1",
      [id],
    );
    expect(rows[0].non_billable_minutes).toBe(60);
  });

  it("an entry lasts 1 minute to 24 hours; billable minutes stay within it", async () => {
    for (const [minutes, billable] of [
      [0, 0],
      [1441, 0],
      [60, 61],
      [60, -1],
    ]) {
      expectDbError(
        await pgErrorOf(
          insertEntry(pool, { userId: worker, projectId, minutes, billable }),
        ),
        "23514",
      );
    }
    await insertEntry(pool, {
      userId: worker,
      projectId,
      minutes: 1440,
      billable: 0,
    });
    await insertEntry(pool, { userId: worker, projectId, minutes: 1 });
  });

  it("duration must match the mode's values", async () => {
    expectDbError(
      await q(
        `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
           billable_minutes, client_request_id, request_hash, created_by, updated_by)
         values ($1, $2, $3, 'duration', 60, 61, 0, gen_random_uuid(), repeat('a', 64), $1, $1)`,
        [worker, projectId, daysAgo(1)],
      ),
      "23514",
    );
    // An override needs a reason.
    expectDbError(
      await q(
        `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes, override_minutes,
           duration_minutes, billable_minutes, client_request_id, request_hash, created_by, updated_by)
         values ($1, $2, $3, 'sessions', 60, 30, 30, 0, gen_random_uuid(), repeat('a', 64), $1, $1)`,
        [worker, projectId, daysAgo(1)],
      ),
      "23514",
    );
  });

  it("refuses a blank note and a malformed request hash", async () => {
    expectDbError(
      await q(
        `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
           billable_minutes, description, client_request_id, request_hash, created_by, updated_by)
         values ($1, $2, $3, 'duration', 60, 60, 60, '   ', gen_random_uuid(), repeat('a', 64), $1, $1)`,
        [worker, projectId, daysAgo(1)],
      ),
      "23514",
    );
    expectDbError(
      await q(
        `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
           billable_minutes, client_request_id, request_hash, created_by, updated_by)
         values ($1, $2, $3, 'duration', 60, 60, 60, gen_random_uuid(), 'not-a-hash', $1, $1)`,
        [worker, projectId, daysAgo(1)],
      ),
      "23514",
    );
  });

  it("a task must belong to the entry's project (composite foreign key)", async () => {
    const other = await insertProject(pool, clientId, boss);
    const foreignTask = await insertTask(pool, other, boss);
    expectDbError(
      await pgErrorOf(
        insertEntry(pool, { userId: worker, projectId, taskId: foreignTask }),
      ),
      "23503",
    );
    const ownTask = await insertTask(pool, projectId, boss);
    await insertEntry(pool, { userId: worker, projectId, taskId: ownTask });
  });

  it("a request id is unique per creator", async () => {
    const sql = `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
        billable_minutes, client_request_id, request_hash, created_by, updated_by)
      values ($1, $2, $3, 'duration', 60, 60, 60, '00000000-0000-4000-8000-000000000001', repeat('a', 64), $1, $1)`;
    await pool.query(sql, [worker, projectId, daysAgo(1)]);
    expectDbError(await q(sql, [worker, projectId, daysAgo(2)]), "23505");
  });
});

describe("time_entry guard", () => {
  it("entries are never deleted or truncated", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await q("delete from time_entry where id = $1", [id]),
      "42501",
      M.noDelete,
    );
    expectDbError(await q("truncate time_budget"), "42501", M.noTruncate);
    expectDbError(
      await q("truncate project_time_setting"),
      "42501",
      M.noTruncate,
    );
  });

  it("the employee, project and creation details never change", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    const other = await insertProject(pool, clientId, boss);
    for (const set of [
      `user_id = '${boss}'`,
      `project_id = '${other}'`,
      "created_at = now() - interval '1 day'",
      "client_request_id = gen_random_uuid()",
      "request_hash = repeat('b', 64)",
    ]) {
      expectDbError(
        await q(
          `update time_entry set ${set}, version = version + 1 where id = $1`,
          [id],
        ),
        "42501",
        M.identity,
      );
    }
  });

  it("every update increases the version by exactly one; inserts start at 1", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await q("update time_entry set description = 'x' where id = $1", [id]),
      "23514",
      M.version,
    );
    expectDbError(
      await q(
        "update time_entry set description = 'x', version = version + 2 where id = $1",
        [id],
      ),
      "23514",
      M.version,
    );
    await pool.query(
      "update time_entry set description = 'x', version = version + 1 where id = $1",
      [id],
    );
  });

  it("voiding changes only the void columns; a voided entry never changes", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await q(
        `update time_entry set voided_at = now(), voided_by = $2, void_reason = 'Synthetic reason',
           entered_minutes = 30, duration_minutes = 30, billable_minutes = 30, version = version + 1 where id = $1`,
        [id, boss],
      ),
      "23514",
      M.voidOnly,
    );
    await pool.query(
      `update time_entry set voided_at = now(), voided_by = $2, void_reason = 'Synthetic reason',
         version = version + 1 where id = $1`,
      [id, boss],
    );
    expectDbError(
      await q(
        "update time_entry set description = 'later', version = version + 1 where id = $1",
        [id],
      ),
      "42501",
      M.voided,
    );
    expectDbError(
      await q(
        "update time_entry set voided_at = null, voided_by = null, void_reason = null, version = version + 1 where id = $1",
        [id],
      ),
      "42501",
      M.voided,
    );
  });

  it("a void needs a reason; a replacement needs a void", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await q(
        "update time_entry set voided_at = now(), version = version + 1 where id = $1",
        [id],
      ),
      "23514",
    );
    const other = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await q(
        "update time_entry set replaced_by_entry_id = $2, version = version + 1 where id = $1",
        [id, other],
      ),
      "23514",
    );
  });

  it("a replacement link needs a new entry of the same employee, date and duration in another project", async () => {
    const other = await insertProject(pool, clientId, boss);
    await joinTeam(pool, other, worker);
    const id = await insertEntry(pool, { userId: worker, projectId });
    const voidInto = (replacement: string) =>
      `update time_entry set voided_at = now(), voided_by = '${boss}', void_reason = 'Moved',
         replaced_by_entry_id = '${replacement}', version = version + 1 where id = '${id}'`;
    // An older entry (not written in this transaction).
    const old = await insertEntry(pool, { userId: worker, projectId: other });
    expectDbError(await q(voidInto(old)), "23514", M.replacement);
    // Same transaction, but another duration, date or the same project.
    for (const values of [
      { projectId: other, minutes: 30 },
      { projectId: other, workDate: daysAgo(2) },
      { projectId },
    ]) {
      expectDbError(
        await tx(async (c) => {
          const r = await insertEntry(c, { userId: worker, ...values });
          await c.query(voidInto(r));
        }),
        "23514",
        M.replacement,
      );
    }
    // An existing entry updated (not inserted) in this transaction.
    expectDbError(
      await tx(async (c) => {
        await c.query(
          "update time_entry set description = 'touched', version = version + 1 where id = $1",
          [old],
        );
        await c.query(voidInto(old));
      }),
      "23514",
      M.replacement,
    );
    // Nothing of a failed move remains: no replacement, original untouched.
    const count = async () =>
      (
        await pool.query<{ n: number }>(
          "select count(*)::int as n from time_entry",
        )
      ).rows[0].n;
    const before = await count();
    expectDbError(
      await tx(async (c) => {
        const r = await insertEntry(c, {
          userId: worker,
          projectId: other,
          minutes: 30,
        });
        await c.query(voidInto(r));
      }),
      "23514",
      M.replacement,
    );
    expect(await count()).toBe(before);
    // A real move: the replacement is inserted by the same transaction.
    let replacement = "";
    expect(
      await tx(async (c) => {
        replacement = await insertEntry(c, {
          userId: worker,
          projectId: other,
        });
        await c.query(voidInto(replacement));
      }),
    ).toBeNull();
    // A voided original can never be linked again.
    const second = await insertEntry(pool, { userId: worker, projectId });
    expectDbError(
      await tx(async (c) => {
        const r = await insertEntry(c, { userId: worker, projectId: other });
        await c.query(
          `update time_entry set voided_at = now(), voided_by = $3, void_reason = 'Moved',
             replaced_by_entry_id = $2, version = version + 1 where id = $1`,
          [second, r, boss],
        );
        await c.query(
          `update time_entry set replaced_by_entry_id = $2, version = version + 1 where id = $1`,
          [id, r],
        );
      }),
      "42501",
      M.voided,
    );
    // One replacement never serves two originals.
    expectDbError(
      await tx(async (c) => {
        const r = await insertEntry(c, { userId: worker, projectId: other });
        const third = await insertEntry(c, { userId: worker, projectId });
        for (const original of [second, third]) {
          await c.query(
            `update time_entry set voided_at = now(), voided_by = $3, void_reason = 'Moved',
               replaced_by_entry_id = $2, version = version + 1 where id = $1`,
            [original, r, boss],
          );
        }
      }),
      "23505",
    );
  });

  it("an entry cannot start voided", async () => {
    expectDbError(
      await q(
        `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
           billable_minutes, client_request_id, request_hash, created_by, updated_by, voided_at, voided_by, void_reason)
         values ($1, $2, $3, 'duration', 60, 60, 60, gen_random_uuid(), repeat('a', 64), $1, $1, now(), $1, 'x')`,
        [worker, projectId, daysAgo(1)],
      ),
      "42501",
      M.voided,
    );
  });

  it("archived projects and clients are read-only; completed projects can still be corrected", async () => {
    const id = await insertEntry(pool, { userId: worker, projectId });
    await completeProject(pool, projectId);
    await pool.query(
      "update time_entry set description = 'fix', version = version + 1 where id = $1",
      [id],
    );
    await insertEntry(pool, { userId: worker, projectId });
    await archiveProject(pool, projectId);
    expectDbError(
      await pgErrorOf(insertEntry(pool, { userId: worker, projectId })),
      "42501",
      M.archivedProject,
    );
    expectDbError(
      await q(
        "update time_entry set description = 'late', version = version + 1 where id = $1",
        [id],
      ),
      "42501",
      M.archivedProject,
    );
    await pool.query(
      "update client set status = 'inactive', deactivated_at = now(), archived_at = now() where id = $1",
      [clientId],
    );
    expectDbError(
      await pgErrorOf(insertEntry(pool, { userId: worker, projectId })),
      "42501",
      M.archivedClient,
    );
  });

  it("no time on a future date (company timezone)", async () => {
    expectDbError(
      await pgErrorOf(
        insertEntry(pool, { userId: worker, projectId, workDate: daysAgo(-1) }),
      ),
      "23514",
      M.futureDate,
    );
    const id = await insertEntry(pool, {
      userId: worker,
      projectId,
      workDate: today(),
    });
    expectDbError(
      await q(
        "update time_entry set work_date = $2, version = version + 1 where id = $1",
        [id, daysAgo(-1)],
      ),
      "23514",
      M.futureDate,
    );
  });
});

describe("eligibility", () => {
  it("the owner and current team members are eligible; others are not", async () => {
    await insertEntry(pool, { userId: boss, projectId });
    await insertEntry(pool, { userId: worker, projectId });
    const outsider = await person("Outsider");
    expectDbError(
      await pgErrorOf(insertEntry(pool, { userId: outsider, projectId })),
      "23514",
      M.notEligible,
    );
  });

  it("an inactive employee cannot get new time, but old entries can be corrected", async () => {
    const id = await insertEntry(pool, {
      userId: worker,
      projectId,
      workDate: daysAgo(3),
    });
    await deactivateRow(pool, worker);
    expectDbError(
      await pgErrorOf(insertEntry(pool, { userId: worker, projectId })),
      "23514",
      M.inactiveEmployee,
    );
    await pool.query(
      "update time_entry set description = 'fix', version = version + 1 where id = $1",
      [id],
    );
  });

  it("a former member is eligible inside their assignment period, the removal day included", async () => {
    const former = await person("Former Member");
    await pool.query(
      `insert into project_assignment (project_id, user_id, assigned_at)
       values ($1, $2, (($3::date)::timestamp at time zone 'Asia/Dhaka') + interval '10 hours')`,
      [projectId, former, daysAgo(10)],
    );
    await pool.query(
      `update project_assignment set removed_at = (($3::date)::timestamp at time zone 'Asia/Dhaka') + interval '15 hours'
        where project_id = $1 and user_id = $2`,
      [projectId, former, daysAgo(5)],
    );
    await insertEntry(pool, {
      userId: former,
      projectId,
      workDate: daysAgo(10),
    });
    await insertEntry(pool, {
      userId: former,
      projectId,
      workDate: daysAgo(5),
    });
    for (const d of [daysAgo(11), daysAgo(4)]) {
      expectDbError(
        await pgErrorOf(
          insertEntry(pool, { userId: former, projectId, workDate: d }),
        ),
        "23514",
        M.notEligible,
      );
    }
    // Changing the date of an entry re-checks eligibility.
    const id = await insertEntry(pool, {
      userId: former,
      projectId,
      workDate: daysAgo(7),
    });
    expectDbError(
      await q(
        "update time_entry set work_date = $2, version = version + 1 where id = $1",
        [id, daysAgo(2)],
      ),
      "23514",
      M.notEligible,
    );
  });
});

describe("work sessions", () => {
  const d = () => daysAgo(2);

  it("an entry's sessions are stored with exact minutes", async () => {
    let id = "";
    const err = await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker,
        projectId,
        workDate: d(),
        sessions: [
          [dhaka(d(), "09:00"), dhaka(d(), "11:30")],
          [
            dhaka(d(), "22:00"),
            new Date(
              Date.parse(dhaka(d(), "22:00")) + 240 * 60_000,
            ).toISOString(),
          ],
        ],
      });
    });
    expect(err).toBeNull();
    const { rows } = await pool.query<{ minutes: number }>(
      "select minutes from time_entry_session where time_entry_id = $1 order by started_at",
      [id],
    );
    expect(rows.map((r) => r.minutes)).toEqual([150, 240]);
  });

  it("sessions start on the work date, end by now, are whole minutes and do not overlap", async () => {
    // Starts the day before the work date.
    expectDbError(
      await tx((c) =>
        insertSessionsEntry(c, {
          userId: worker,
          projectId,
          workDate: d(),
          sessions: [[dhaka(daysAgo(3), "23:00"), dhaka(d(), "01:00")]],
        }),
      ),
      "23514",
      M.sessionDate,
    );
    // Overlapping sessions of one entry.
    expectDbError(
      await tx((c) =>
        insertSessionsEntry(c, {
          userId: worker,
          projectId,
          workDate: d(),
          sessions: [
            [dhaka(d(), "09:00"), dhaka(d(), "11:00")],
            [dhaka(d(), "10:30"), dhaka(d(), "12:00")],
          ],
        }),
      ),
      "23514",
      M.sessionOverlap,
    );
    // Touching sessions are fine.
    expect(
      await tx((c) =>
        insertSessionsEntry(c, {
          userId: worker,
          projectId,
          workDate: d(),
          sessions: [
            [dhaka(d(), "09:00"), dhaka(d(), "10:00")],
            [dhaka(d(), "10:00"), dhaka(d(), "11:00")],
          ],
        }),
      ),
    ).toBeNull();
    // Seconds are refused.
    expectDbError(
      await tx((c) =>
        insertSessionsEntry(c, {
          userId: worker,
          projectId,
          workDate: d(),
          sessions: [
            [
              dhaka(d(), "09:00"),
              new Date(Date.parse(dhaka(d(), "10:00")) + 30_000).toISOString(),
            ],
          ],
        }),
      ),
      "23514",
    );
  });

  it("a session may end at now(), never later (strict, no clock tolerance)", async () => {
    // A session ending `endSql`, starting one minute before the earlier of
    // its end and the current minute: the work date (the company date of
    // the start) is never in the future, and a session may cross midnight.
    const sessionEndingAt = (endSql: string) => {
      const start = `(least(${endSql}, date_trunc('minute', now())) - interval '1 minute')`;
      const minutes = `(extract(epoch from (${endSql}) - ${start}) / 60)::int`;
      return tx(async (c) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes, duration_minutes,
             billable_minutes, client_request_id, request_hash, created_by, updated_by)
           values ($1, $2, (${start} at time zone 'Asia/Dhaka')::date, 'sessions', ${minutes}, ${minutes},
             ${minutes}, gen_random_uuid(), repeat('a', 64), $1, $1) returning id`,
          [worker, projectId],
        );
        await c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
           values ($1, $2, ${start}, ${endSql}, $2)`,
          [rows[0].id, worker],
        );
      });
    };
    // The current minute: its exact timestamp is not after now().
    expect(await sessionEndingAt("date_trunc('minute', now())")).toBeNull();
    // Ended in the past.
    expect(
      await sessionEndingAt("date_trunc('minute', now()) - interval '1 hour'"),
    ).toBeNull();
    for (const ahead of ["1 minute", "5 minutes"]) {
      expectDbError(
        await sessionEndingAt(
          `date_trunc('minute', now()) + interval '${ahead}'`,
        ),
        "23514",
        M.sessionFuture,
      );
    }
  });

  it("the session total and the mode are checked at commit", async () => {
    // Stated total differs from the sessions.
    expectDbError(
      await tx(async (c) => {
        const { rows } = await c.query<{ id: string }>(
          `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes, duration_minutes,
             billable_minutes, client_request_id, request_hash, created_by, updated_by)
           values ($1, $2, $3, 'sessions', 60, 60, 60, gen_random_uuid(), repeat('a', 64), $1, $1) returning id`,
          [worker, projectId, d()],
        );
        await c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
           values ($1, $2, $3, $4, $2)`,
          [rows[0].id, worker, dhaka(d(), "09:00"), dhaka(d(), "09:30")],
        );
      }),
      "23514",
      M.sessionSum,
    );
    // A sessions entry without sessions.
    expectDbError(
      await tx((c) =>
        c.query(
          `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes, duration_minutes,
             billable_minutes, client_request_id, request_hash, created_by, updated_by)
           values ($1, $2, $3, 'sessions', 60, 60, 60, gen_random_uuid(), repeat('a', 64), $1, $1)`,
          [worker, projectId, d()],
        ),
      ),
      "23514",
      M.sessionMode,
    );
    // A duration entry with a session.
    const id = await insertEntry(pool, {
      userId: worker,
      projectId,
      workDate: d(),
    });
    expectDbError(
      await tx((c) =>
        c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
           values ($1, $2, $3, $4, $2)`,
          [id, worker, dhaka(d(), "09:00"), dhaka(d(), "10:00")],
        ),
      ),
      "23514",
      M.sessionMode,
    );
  });

  it("sessions are never changed or deleted, only superseded once", async () => {
    let id = "";
    await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker,
        projectId,
        workDate: d(),
        sessions: [[dhaka(d(), "09:00"), dhaka(d(), "10:00")]],
      });
    });
    expectDbError(
      await q(
        "update time_entry_session set ended_at = ended_at + interval '1 minute' where time_entry_id = $1",
        [id],
      ),
      "42501",
      M.sessionImmutable,
    );
    expectDbError(
      await q("delete from time_entry_session where time_entry_id = $1", [id]),
      "42501",
      M.noDelete,
    );
    expectDbError(
      await tx(async (c) => {
        await c.query(
          "update time_entry_session set superseded_at = now(), superseded_by = $2 where time_entry_id = $1",
          [id, boss],
        );
        await c.query(
          "update time_entry_session set superseded_at = now(), superseded_by = $2 where time_entry_id = $1",
          [id, boss],
        );
      }),
      "42501",
      M.sessionImmutable,
    );
    // A correct replacement: supersede, add the new session, update the total.
    expect(
      await tx(async (c) => {
        await c.query(
          "update time_entry_session set superseded_at = now(), superseded_by = $2 where time_entry_id = $1",
          [id, boss],
        );
        await c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
           values ($1, $2, $3, $4, $2)`,
          [id, worker, dhaka(d(), "13:00"), dhaka(d(), "15:00")],
        );
        await c.query(
          `update time_entry set sessions_minutes = 120, duration_minutes = 120, billable_minutes = 120,
             version = version + 1 where id = $1`,
          [id],
        );
      }),
    ).toBeNull();
  });

  it("sessions change only together with their entry (version and lifecycle)", async () => {
    let id = "";
    await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker,
        projectId,
        workDate: d(),
        sessions: [[dhaka(d(), "09:00"), dhaka(d(), "10:00")]],
      });
    });
    // Same total, so the sum check alone would pass.
    const swapSession = async (c: Parameters<Parameters<typeof tx>[0]>[0]) => {
      await c.query(
        "update time_entry_session set superseded_at = now(), superseded_by = $2 where time_entry_id = $1",
        [id, boss],
      );
      await c.query(
        `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
         values ($1, $2, $3, $4, $2)`,
        [id, worker, dhaka(d(), "11:00"), dhaka(d(), "12:00")],
      );
    };
    expectDbError(await tx(swapSession), "42501", M.sessionWithEntry);
    // Locking the entry (no write, no new version) is not enough either.
    expectDbError(
      await tx(async (c) => {
        await c.query("select 1 from time_entry where id = $1 for update", [
          id,
        ]);
        await swapSession(c);
      }),
      "42501",
      M.sessionWithEntry,
    );
    const { rows } = await pool.query<{ version: number }>(
      "select version from time_entry where id = $1",
      [id],
    );
    expect(rows[0].version).toBe(1);
    // Writing the entry too runs its lifecycle rules: archived is read-only.
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    expectDbError(
      await tx(async (c) => {
        await swapSession(c);
        await c.query(
          "update time_entry set version = version + 1 where id = $1",
          [id],
        );
      }),
      "42501",
      M.archivedProject,
    );
  });

  it("sessions of a voided entry cannot change", async () => {
    let id = "";
    await tx(async (c) => {
      id = await insertSessionsEntry(c, {
        userId: worker,
        projectId,
        workDate: d(),
        sessions: [[dhaka(d(), "09:00"), dhaka(d(), "10:00")]],
      });
    });
    await pool.query(
      `update time_entry set voided_at = now(), voided_by = $2, void_reason = 'Synthetic', version = version + 1
        where id = $1`,
      [id, boss],
    );
    expectDbError(
      await tx((c) =>
        c.query(
          `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
           values ($1, $2, $3, $4, $2)`,
          [id, worker, dhaka(d(), "11:00"), dhaka(d(), "12:00")],
        ),
      ),
      "42501",
      M.sessionVoided,
    );
  });

  it("time entries and sessions are only written in READ COMMITTED", async () => {
    for (const level of ["REPEATABLE READ"] as const) {
      expectDbError(
        await tx((c) => insertEntry(c, { userId: worker, projectId }), level),
        "0A000",
        M.isolation,
      );
    }
    const c = await pool.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      expectDbError(
        await pgErrorOf(insertEntry(c, { userId: worker, projectId })),
        "0A000",
        M.isolation,
      );
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });
});

describe("planned hours and billing defaults", () => {
  const insertBudget = (taskId: string | null, proposed: number | null) =>
    pool.query<{ id: string }>(
      `insert into time_budget (project_id, task_id, proposed_minutes, created_by, updated_by)
       values ($1, $2, $3, $4, $4) returning id`,
      [projectId, taskId, proposed, boss],
    );

  it("one row per project and per task; values from 0 to 100,000 hours", async () => {
    await insertBudget(null, 0);
    expectDbError(await pgErrorOf(insertBudget(null, 60)), "23505");
    const t = await insertTask(pool, projectId, boss);
    await insertBudget(t, 6_000_000);
    expectDbError(await pgErrorOf(insertBudget(t, 60)), "23505");
    const t2 = await insertTask(pool, projectId, boss);
    expectDbError(await pgErrorOf(insertBudget(t2, 6_000_001)), "23514");
    expectDbError(await pgErrorOf(insertBudget(t2, -1)), "23514");
  });

  it("never deleted; project, task and creation details fixed; version +1", async () => {
    const t = await insertTask(pool, projectId, boss);
    const t2 = await insertTask(pool, projectId, boss);
    const { rows } = await insertBudget(t, 60);
    const id = rows[0].id;
    expectDbError(
      await q("delete from time_budget where id = $1", [id]),
      "42501",
      M.noDelete,
    );
    expectDbError(
      await q(
        "update time_budget set task_id = $2, version = version + 1 where id = $1",
        [id, t2],
      ),
      "42501",
      M.identity,
    );
    expectDbError(
      await q("update time_budget set proposed_minutes = 30 where id = $1", [
        id,
      ]),
      "23514",
      M.version,
    );
    await pool.query(
      "update time_budget set proposed_minutes = 30, version = version + 1 where id = $1",
      [id],
    );
  });

  it("billing defaults follow the same rules; archived projects are read-only", async () => {
    await pool.query(
      `insert into project_time_setting (project_id, billable_by_default, created_by, updated_by)
       values ($1, false, $2, $2)`,
      [projectId, boss],
    );
    expectDbError(
      await q("delete from project_time_setting where project_id = $1", [
        projectId,
      ]),
      "42501",
      M.noDelete,
    );
    expectDbError(
      await q(
        "update project_time_setting set billable_by_default = true where project_id = $1",
        [projectId],
      ),
      "23514",
      M.version,
    );
    await completeProject(pool, projectId);
    await pool.query(
      "update project_time_setting set billable_by_default = true, version = version + 1 where project_id = $1",
      [projectId],
    );
    await archiveProject(pool, projectId);
    expectDbError(
      await q(
        "update project_time_setting set billable_by_default = false, version = version + 1 where project_id = $1",
        [projectId],
      ),
      "42501",
      M.archivedProject,
    );
    expectDbError(
      await pgErrorOf(insertBudget(null, 60)),
      "42501",
      M.archivedProject,
    );
  });
});
