// Review finding L2 (approved fix, 2026-12-16), migration 0008
// (chronexa_project_restore_guard): restoring an archived project (an
// UPDATE that clears archived_at) may change nothing else. Only
// archived_at / archived_by (cleared), version (+1), updated_by and
// updated_at may change in the restoring statement. Restoring under an
// archived client stays refused by chronexa_project_guard (0007).
// Direct SQL, as a database client would send it. Synthetic data.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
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
import { pgErrorOf } from "@/test/locks";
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
  it("the migration carries the message the tests expect", () => {
    const sql = readFileSync(
      join(process.cwd(), "db/migrations/0008_project_restore_guard.sql"),
      "utf8",
    );
    expect(sql).toContain(RESTORE_MESSAGE);
    expect(sql).toContain('CREATE TRIGGER "project_restore_guard"');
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
