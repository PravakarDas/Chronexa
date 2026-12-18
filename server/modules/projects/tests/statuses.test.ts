// Project status administration: seed, invariants (service and database),
// inactive statuses on existing projects, and sync between code and SQL.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asc } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import {
  DEFAULT_PROJECT_STATUSES,
  STATUS_COLORS,
} from "@/server/modules/projects/constants";
import { changeProjectStatus } from "@/server/modules/projects/lifecycle-service";
import { CLIENT_OPEN_PROJECTS_GUARD_MESSAGE } from "@/server/modules/projects/public-api";
import { PROJECT_GUARD_MESSAGES } from "@/server/modules/projects/repository";
import { projectStatus } from "@/server/modules/projects/schema";
import {
  activateStatus,
  createStatus,
  deactivateStatus,
  listStatusesForAdmin,
  reorderStatuses,
  setDefaultStatus,
  updateStatus,
} from "@/server/modules/projects/status-service";
import {
  getProject,
  getKanban,
} from "@/server/modules/projects/project-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  FULL,
  employeeWith,
  makeProject,
  moveTo,
  projectRow,
  statusByLabel,
} from "./helpers";

const MIGRATION = readFileSync(
  join(process.cwd(), "db/migrations/0007_project_management.sql"),
  "utf8",
);

let admin: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  admin = await employeeWith(
    [...FULL, ["projects.manage_statuses", null]],
    "Status Admin",
  );
});

async function statuses() {
  return db.select().from(projectStatus).orderBy(asc(projectStatus.sortOrder));
}

describe("code and migration agree", () => {
  it("the seeded statuses match DEFAULT_PROJECT_STATUSES (and the test reset)", async () => {
    const rows = await statuses();
    expect(
      rows.map((r) => ({
        label: r.label,
        category: r.category,
        color: r.color,
        sortOrder: r.sortOrder,
        isDefault: r.isDefault,
      })),
    ).toEqual([...DEFAULT_PROJECT_STATUSES]);
    for (const s of DEFAULT_PROJECT_STATUSES) {
      expect(MIGRATION).toContain(
        `('${s.label}', '${s.category}', '${s.color}', ${s.sortOrder}, ${s.isDefault})`,
      );
    }
  });

  it("the colour palette matches the database check", () => {
    const m = /"project_status_color_ck" CHECK \([^)]*in \(([^)]*)\)\)/.exec(
      MIGRATION,
    );
    expect(m).not.toBeNull();
    const sqlColors = (m?.[1] ?? "")
      .split(",")
      .map((s) => s.trim().replace(/'/g, ""));
    expect(sqlColors).toEqual([...STATUS_COLORS]);
  });

  it("every database guard message the services translate is raised by the migration", () => {
    for (const message of [
      ...Object.keys(PROJECT_GUARD_MESSAGES),
      CLIENT_OPEN_PROJECTS_GUARD_MESSAGE,
    ]) {
      expect(MIGRATION).toContain(`'${message}'`);
    }
  });
});

describe("administration", () => {
  it("needs projects.manage_statuses", async () => {
    const plain = await employeeWith(FULL);
    expect(await errorCode(listStatusesForAdmin(plain.actor))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(
        createStatus(plain.actor, { label: "X", category: "open" }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("creates, renames and recolours; categories never change; labels are unique", async () => {
    const { statusId } = await createStatus(admin.actor, {
      label: "Testing",
      category: "open",
      color: "teal",
    });
    const r = await updateStatus(admin.actor, {
      statusId,
      expectedVersion: 1,
      label: "QA",
      color: "orange",
    });
    expect(r).toEqual({ changed: true, version: 2 });
    // category is not an input
    await updateStatus(admin.actor, {
      statusId,
      expectedVersion: 2,
      category: "completed",
      label: "QA 2",
    });
    expect((await statuses()).find((s) => s.id === statusId)?.category).toBe(
      "open",
    );
    expect(
      await errorCode(
        createStatus(admin.actor, { label: "qa 2", category: "open" }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        createStatus(admin.actor, {
          label: "Pink",
          category: "open",
          color: "pink",
        }),
      ),
    ).toBe("VALIDATION");
    // Database: category immutable, no deletion.
    const cat = await pool
      .query("update project_status set category = 'completed' where id = $1", [
        statusId,
      ])
      .catch((e) => e);
    expect(cat.code).toBe("42501");
    const del = await pool
      .query("delete from project_status where id = $1", [statusId])
      .catch((e) => e);
    expect(del.code).toBe("42501");
  });

  it("the default status and the last active status of a category cannot be deactivated", async () => {
    const def = await statusByLabel("Not Started");
    expect(
      await errorCode(
        deactivateStatus(admin.actor, {
          statusId: def.id,
          expectedVersion: def.version,
        }),
      ),
    ).toBe("CONFLICT");
    const hold = await statusByLabel("On Hold");
    expect(
      await errorCode(
        deactivateStatus(admin.actor, {
          statusId: hold.id,
          expectedVersion: hold.version,
        }),
      ),
    ).toBe("CONFLICT");
    // With a second on-hold status, one may be deactivated.
    const { statusId } = await createStatus(admin.actor, {
      label: "Paused",
      category: "on_hold",
    });
    await deactivateStatus(admin.actor, {
      statusId: hold.id,
      expectedVersion: hold.version,
    });
    expect(
      await errorCode(
        deactivateStatus(admin.actor, { statusId, expectedVersion: 1 }),
      ),
    ).toBe("CONFLICT");
    await activateStatus(admin.actor, {
      statusId: hold.id,
      expectedVersion: hold.version + 1,
    });
  });

  it("the database enforces one active status per category and exactly one default", async () => {
    const hold = await statusByLabel("On Hold");
    const last = await pool
      .query("update project_status set is_active = false where id = $1", [
        hold.id,
      ])
      .catch((e) => e);
    expect(last).toMatchObject({
      code: "23514",
      message: expect.stringMatching(/at least one active status/),
    });

    const def = await statusByLabel("Not Started");
    const none = await pool
      .query("update project_status set is_default = false where id = $1", [
        def.id,
      ])
      .catch((e) => e);
    expect(none).toMatchObject({
      code: "23514",
      message: expect.stringMatching(/one default/),
    });

    const prog = await statusByLabel("In Progress");
    const two = await pool
      .query("update project_status set is_default = true where id = $1", [
        prog.id,
      ])
      .catch((e) => e);
    expect(two.code).toBe("23505");

    // The default must be an active open status (row check).
    const closedDefault = await pool
      .query(
        `update project_status set is_default = (label = 'Completed')
          where label in ('Not Started', 'Completed')`,
      )
      .catch((e) => e);
    expect(closedDefault.code).toBe("23514");
  });

  it("changing the default clears the previous one", async () => {
    const prog = await statusByLabel("In Progress");
    await setDefaultStatus(admin.actor, {
      statusId: prog.id,
      expectedVersion: prog.version,
    });
    const defaults = (await statuses())
      .filter((s) => s.isDefault)
      .map((s) => s.label);
    expect(defaults).toEqual(["In Progress"]);
    const hold = await statusByLabel("On Hold");
    expect(
      await errorCode(
        setDefaultStatus(admin.actor, {
          statusId: hold.id,
          expectedVersion: hold.version,
        }),
      ),
    ).toBe("CONFLICT");
    // New projects start in the new default.
    const { projectId } = await makeProject(admin.actor);
    expect((await projectRow(projectId)).statusId).toBe(prog.id);
  });

  it("reorder must list every status once", async () => {
    const ids = (await statuses()).map((s) => s.id);
    const reversed = [...ids].reverse();
    expect(
      await reorderStatuses(admin.actor, { orderedIds: reversed }),
    ).toEqual({ changed: true });
    expect((await statuses()).map((s) => s.id)).toEqual(reversed);
    expect(
      await errorCode(
        reorderStatuses(admin.actor, { orderedIds: reversed.slice(1) }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("inactive statuses", () => {
  it("stay on projects, show on the board while used, and cannot be newly chosen", async () => {
    const { statusId } = await createStatus(admin.actor, {
      label: "Design",
      category: "open",
    });
    const a = await makeProject(admin.actor);
    const b = await makeProject(admin.actor);
    await changeProjectStatus(admin.actor, {
      projectId: a.projectId,
      expectedVersion: 1,
      statusId,
    });
    await deactivateStatus(admin.actor, { statusId, expectedVersion: 1 });

    expect((await projectRow(a.projectId)).statusId).toBe(statusId);
    expect((await getProject(admin.actor, a.projectId)).status).toMatchObject({
      id: statusId,
      active: false,
    });
    const board = await getKanban(admin.actor);
    expect(board.columns.find((c) => c.status.id === statusId)).toMatchObject({
      total: 1,
    });

    expect(
      await errorCode(
        changeProjectStatus(admin.actor, {
          projectId: b.projectId,
          expectedVersion: 1,
          statusId,
        }),
      ),
    ).toBe("CONFLICT");
    // Direct SQL is refused too.
    const err = await pool
      .query("update project set status_id = $1 where id = $2", [
        statusId,
        b.projectId,
      ])
      .catch((e) => e);
    expect(err).toMatchObject({
      code: "23514",
      message: expect.stringMatching(/inactive project status/),
    });

    // Once unused, the inactive column disappears.
    const prog = await statusByLabel("In Progress");
    await changeProjectStatus(admin.actor, {
      projectId: a.projectId,
      expectedVersion: 2,
      statusId: prog.id,
    });
    expect(
      (await getKanban(admin.actor)).columns.some(
        (c) => c.status.id === statusId,
      ),
    ).toBe(false);
  });

  // Regression (2026-12-17): the usage count was a correlated subquery in
  // the select list of a single-table Drizzle query. Drizzle drops table
  // qualifiers there, so the subquery compared project.status_id with
  // project.id and every count was 0.
  it("the administration list counts every project per status, active and inactive", async () => {
    const { statusId } = await createStatus(admin.actor, {
      label: "Design",
      category: "open",
    });
    const a = await makeProject(admin.actor);
    await makeProject(admin.actor);
    await makeProject(admin.actor);
    await moveTo(admin.actor, a.projectId, "Design");
    await deactivateStatus(admin.actor, { statusId, expectedVersion: 1 });

    const rows = await listStatusesForAdmin(admin.actor);
    const countOf = (label: string) =>
      rows.find((r) => r.label === label)?.projectCount;
    expect(rows.find((r) => r.id === statusId)).toMatchObject({
      active: false,
      projectCount: 1,
    });
    expect(countOf("Not Started")).toBe(2);
    expect(countOf("In Progress")).toBe(0);

    // Every row agrees with the stored projects (ground truth in SQL).
    const { rows: truth } = await pool.query<{ id: string; n: number }>(
      `select s.id, count(p.id)::int as n
         from project_status s left join project p on p.status_id = s.id
        group by s.id`,
    );
    const expected = new Map(truth.map((t) => [t.id, t.n]));
    for (const r of rows) expect(r.projectCount).toBe(expected.get(r.id));
    expect(rows).toHaveLength(truth.length);

    // Reactivated, the status keeps its projects counted.
    await activateStatus(admin.actor, { statusId, expectedVersion: 2 });
    expect(
      (await listStatusesForAdmin(admin.actor)).find((r) => r.id === statusId),
    ).toMatchObject({ active: true, projectCount: 1 });
  });

  it("the status category on a project always matches its status (composite foreign key)", async () => {
    const { projectId } = await makeProject(admin.actor);
    const prog = await statusByLabel("In Progress");
    const err = await pool
      .query(
        "update project set status_id = $1, status_category = 'on_hold' where id = $2",
        [prog.id, projectId],
      )
      .catch((e) => e);
    expect(err.code).toBe("23503");
  });
});
