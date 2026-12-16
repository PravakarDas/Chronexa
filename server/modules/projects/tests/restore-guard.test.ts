// Review finding L2 (approved fix, 2026-12-16), migrations 0008 and 0010
// (chronexa_project_restore_guard): restoring an archived project (an
// UPDATE that clears archived_at) may change nothing else. Only
// archived_at / archived_by (cleared), version (+1), updated_by and
// updated_at may change in the restoring statement. Restoring under an
// archived client stays refused by chronexa_project_guard (0007).
//
// 0010 delivers the guard again because the development database recorded
// 0008 while it was still the empty placeholder. chronexa_test runs every
// migration from scratch (0008, then 0010), so the "missing objects" path
// of 0010 is tested by dropping the objects inside a transaction, running
// the 0010 statements and rolling back. Direct SQL, as a database client
// would send it. Synthetic data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  archiveClient,
  deactivateClient,
} from "@/server/modules/clients/client-service";
import {
  archiveProject,
  restoreProject,
} from "@/server/modules/projects/lifecycle-service";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { openConnection, pgErrorOf, releaseConnections } from "@/test/locks";
import {
  FULL,
  employeeWith,
  makeProject,
  moveTo,
  projectRow,
  statusByLabel,
} from "./helpers";

const RESTORE_MESSAGE =
  "A project restore can only clear the archive and record the update; change other fields after restoring";

let me: Awaited<ReturnType<typeof employeeWith>>;
let other: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  me = await employeeWith(FULL, "Restore Tester");
  other = await employeeWith(FULL, "Other Owner");
});

afterEach(async () => {
  await releaseConnections();
});

const readMigration = (file: string) =>
  readFileSync(join(process.cwd(), "db/migrations", file), "utf8");
const MIGRATION_0008 = readMigration("0008_project_restore_guard.sql");
const MIGRATION_0010 = readMigration("0010_project_restore_guard.sql");

/** The function body between the dollar quotes. */
function functionBody(sql: string): string {
  const m = /AS \$\$([\s\S]*?)\$\$;/.exec(sql);
  if (!m) throw new Error("No function body found");
  return m[1];
}

/** The 0010 statements, as Drizzle runs them (split at the breakpoints). */
const STATEMENTS_0010 = MIGRATION_0010.split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);

async function runMigration0010(c: PoolClient) {
  for (const statement of STATEMENTS_0010) await c.query(statement);
}

/** User triggers named project_restore_guard on project, and whether enabled. */
async function restoreTriggers(c: Pick<PoolClient, "query">) {
  const { rows } = await c.query<{ enabled: string; fn: string }>(
    `select t.tgenabled as enabled, p.proname as fn
       from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'project'::regclass and t.tgname = 'project_restore_guard'
        and not t.tgisinternal`,
  );
  return rows;
}

/** A completed, archived project (via the services). */
async function archived() {
  const p = await makeProject(me.actor, {
    name: "Archived One",
    priority: "low",
  });
  const v = await moveTo(me.actor, p.projectId, "Completed");
  await archiveProject(me.actor, {
    projectId: p.projectId,
    expectedVersion: v,
  });
  return { ...p, row: await projectRow(p.projectId) };
}

/** A restoring UPDATE plus extra assignments (SQL fragments). */
function restoreSql(projectId: string, extra = "", params: unknown[] = []) {
  return pool.query(
    `update project set archived_at = null, archived_by = null, version = version + 1,
       updated_by = owner_user_id, updated_at = now()${extra ? `, ${extra}` : ""}
     where id = $1`,
    [projectId, ...params],
  );
}

describe("restoring an archived project changes nothing else (direct SQL)", () => {
  it("0010 re-creates the 0008 guard idempotently, with the same body and message", () => {
    expect(MIGRATION_0010).toContain(RESTORE_MESSAGE);
    expect(MIGRATION_0010).toContain(
      'CREATE OR REPLACE FUNCTION "chronexa_project_restore_guard"()',
    );
    expect(MIGRATION_0010).toContain(
      'DROP TRIGGER IF EXISTS "project_restore_guard" ON "project";',
    );
    expect(MIGRATION_0010).toContain('CREATE TRIGGER "project_restore_guard"');
    expect(functionBody(MIGRATION_0010)).toBe(functionBody(MIGRATION_0008));
    // Additive only: exactly these three statements, no data changes.
    expect(
      STATEMENTS_0010.map(
        (st) =>
          st
            .replace(/^--.*$/gm, "")
            .trim()
            .split("(")[0]
            .split("\n")[0],
      ),
    ).toEqual([
      'CREATE OR REPLACE FUNCTION "chronexa_project_restore_guard"',
      'DROP TRIGGER IF EXISTS "project_restore_guard" ON "project";',
      'CREATE TRIGGER "project_restore_guard"',
    ]);
    // 0008 itself is unchanged (it carries the same rule).
    expect(MIGRATION_0008).toContain(RESTORE_MESSAGE);
    expect(MIGRATION_0008).toContain('CREATE TRIGGER "project_restore_guard"');
  });

  it("after all migrations, exactly one enabled restore trigger calls the guard", async () => {
    expect(await restoreTriggers(pool)).toEqual([
      { enabled: "O", fn: "chronexa_project_restore_guard" },
    ]);
  });

  it("0010 creates the guard where 0008 left nothing (the development database case)", async () => {
    const a = await archived();
    const { client } = await openConnection();
    await client.query("BEGIN");
    await client.query('DROP TRIGGER "project_restore_guard" ON "project"');
    await client.query('DROP FUNCTION "chronexa_project_restore_guard"()');
    expect(await restoreTriggers(client)).toEqual([]);

    await runMigration0010(client);
    expect(await restoreTriggers(client)).toEqual([
      { enabled: "O", fn: "chronexa_project_restore_guard" },
    ]);

    await client.query("SAVEPOINT probe");
    const refused = await pgErrorOf(
      client.query(
        `update project set archived_at = null, archived_by = null, version = version + 1,
           name = 'Renamed while restoring' where id = $1`,
        [a.projectId],
      ),
    );
    expect(refused).toMatchObject({ code: "42501", message: RESTORE_MESSAGE });
    await client.query("ROLLBACK TO SAVEPOINT probe");
    expect(
      await pgErrorOf(
        client.query(
          "update project set archived_at = null, archived_by = null, version = version + 1 where id = $1",
          [a.projectId],
        ),
      ),
    ).toBeNull();
    await client.query("ROLLBACK");
    // Rolled back: the project is still archived, the guard still in place.
    expect(await projectRow(a.projectId)).toEqual(a.row);
    expect(await restoreTriggers(pool)).toHaveLength(1);
  });

  it("0010 runs cleanly where 0008 already created the guard (fresh databases)", async () => {
    const { client } = await openConnection();
    await client.query("BEGIN");
    await runMigration0010(client);
    await runMigration0010(client);
    expect(await restoreTriggers(client)).toEqual([
      { enabled: "O", fn: "chronexa_project_restore_guard" },
    ]);
    await client.query("ROLLBACK");
  });

  it("a plain restore is accepted", async () => {
    const a = await archived();
    expect(await pgErrorOf(restoreSql(a.projectId))).toBeNull();
    const r = await projectRow(a.projectId);
    expect(r.archivedAt).toBeNull();
    expect(r.archivedBy).toBeNull();
    expect(r.version).toBe(a.row.version + 1);
    expect({
      ...r,
      archivedAt: null,
      archivedBy: null,
      version: 0,
      updatedAt: null,
      updatedBy: null,
    }).toEqual({
      ...a.row,
      archivedAt: null,
      archivedBy: null,
      version: 0,
      updatedAt: null,
      updatedBy: null,
    });
  });

  it.each([
    ["a name change", "name = 'Renamed while restoring'"],
    ["a priority change", "priority = 'urgent'"],
    ["a description change", "description = 'Changed'"],
    ["an internal notes change", "internal_notes = 'Changed'"],
    ["a deadline change", "deadline = '2030-01-01'"],
    ["a completion date change", "actual_completion_date = '2020-01-01'"],
  ])("restore combined with %s is refused", async (_label, extra) => {
    const a = await archived();
    expect(await pgErrorOf(restoreSql(a.projectId, extra))).toMatchObject({
      code: "42501",
      message: RESTORE_MESSAGE,
    });
    expect(await projectRow(a.projectId)).toEqual(a.row);
  });

  it("restore combined with an owner change is refused", async () => {
    const a = await archived();
    expect(
      await pgErrorOf(
        restoreSql(a.projectId, "owner_user_id = $2", [other.user.id]),
      ),
    ).toMatchObject({ code: "42501", message: RESTORE_MESSAGE });
    expect(await projectRow(a.projectId)).toEqual(a.row);
  });

  it("restore combined with a status change is refused", async () => {
    const a = await archived();
    const open = await statusByLabel("In Progress");
    expect(
      await pgErrorOf(
        restoreSql(
          a.projectId,
          "status_id = $2, status_category = 'open', actual_completion_date = null, completed_at = null, completed_by = null",
          [open.id],
        ),
      ),
    ).toMatchObject({ code: "42501", message: RESTORE_MESSAGE });
    expect(await projectRow(a.projectId)).toEqual(a.row);
  });

  it("restore must clear archived_by and add exactly one to the version", async () => {
    const a = await archived();
    const keepBy = pool.query(
      `update project set archived_at = null, version = version + 1, updated_at = now() where id = $1`,
      [a.projectId],
    );
    expect(await pgErrorOf(keepBy)).toMatchObject({
      code: "42501",
      message: RESTORE_MESSAGE,
    });
    for (const version of ["version", "version + 2"]) {
      expect(
        await pgErrorOf(
          pool.query(
            `update project set archived_at = null, archived_by = null, version = ${version}, updated_at = now() where id = $1`,
            [a.projectId],
          ),
        ),
        version,
      ).toMatchObject({ code: "42501", message: RESTORE_MESSAGE });
    }
    expect(await projectRow(a.projectId)).toEqual(a.row);
  });

  it("restore under an archived client is refused (0007 guard), even alone", async () => {
    const a = await archived();
    await deactivateClient(me.actor, {
      clientId: a.clientId,
      expectedVersion: 1,
    });
    await archiveClient(me.actor, { clientId: a.clientId, expectedVersion: 2 });
    expect(await pgErrorOf(restoreSql(a.projectId))).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived client/),
    });
    expect(await projectRow(a.projectId)).toEqual(a.row);
  });

  it("archived projects stay read-only without a restore (0007 guard unchanged)", async () => {
    const a = await archived();
    expect(
      await pgErrorOf(
        pool.query("update project set name = 'X' where id = $1", [
          a.projectId,
        ]),
      ),
    ).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived project is read-only/),
    });
  });
});

describe("the restore service is unchanged", () => {
  it("restores with version + 1 and keeps every other field", async () => {
    const a = await archived();
    const r = await restoreProject(me.actor, {
      projectId: a.projectId,
      expectedVersion: a.row.version,
    });
    expect(r.version).toBe(a.row.version + 1);
    const after = await projectRow(a.projectId);
    expect(after.archivedAt).toBeNull();
    expect(after.archivedBy).toBeNull();
    expect(after.updatedBy).toBe(me.user.id);
    expect(after.name).toBe("Archived One");
    expect(after.priority).toBe("low");
    expect(after.statusCategory).toBe("completed");
    expect(after.actualCompletionDate).toBe(a.row.actualCompletionDate);
  });
});
