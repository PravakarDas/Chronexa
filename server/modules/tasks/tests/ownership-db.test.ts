// Ownership rules of migration 0009 (C3, no exception): task owners and
// assignees of open tasks in non-archived projects are active employees who
// are the project owner or a current team member; every non-archived project
// has an active owner; deactivation never touches archived projects.
// Direct SQL; the service-shaped helpers follow the planned lock order.
// Synthetic data only.
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createEmployee } from "@/test/fixtures";
import { pgErrorOf, releaseConnections } from "@/test/locks";
import { TASK_DB_MESSAGES as M } from "../constants";
import {
  archiveProject,
  assignTask,
  changeProjectOwnerSql,
  completeProject,
  completeTask,
  currentAssignments,
  deactivateRow,
  deactivateSql,
  employeeStatus,
  expectDbError,
  insertProject,
  insertTask,
  joinTeam,
  makeWorld,
  ownershipViolations,
  person,
  projectOwner,
  projectSnapshot,
  removeFromTeamSql,
  reopenProject,
  reopenTask,
  restoreProject,
  taskRow,
  tx,
} from "./helpers";

let boss: string;
let clientId: string;
let projectId: string;
let member: string;
let outsider: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  ({ boss, clientId } = await makeWorld());
  projectId = await insertProject(pool, clientId, boss);
  member = await person("Team Member");
  outsider = await person("Outsider");
  await joinTeam(pool, projectId, member);
});

afterEach(async () => {
  await releaseConnections();
});

const q = (sql: string, params: unknown[] = []) =>
  pgErrorOf(pool.query(sql, params));

describe("choosing owners and assignees", () => {
  it("only active project owners and current team members can own or be assigned", async () => {
    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, outsider)),
      "23514",
      M.ownerNotEligible,
    );
    const leaver = await person("Leaver");
    await joinTeam(pool, projectId, leaver);
    await deactivateRow(pool, leaver);
    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, leaver)),
      "23514",
      M.ownerNotEligible,
    );

    // The project owner needs no team assignment.
    const byOwner = await insertTask(pool, projectId, boss);
    const byMember = await insertTask(pool, projectId, member);
    expectDbError(
      await q("update task set owner_user_id = $2 where id = $1", [
        byMember,
        outsider,
      ]),
      "23514",
      M.ownerNotEligible,
    );

    expectDbError(
      await pgErrorOf(assignTask(pool, byOwner, outsider)),
      "23514",
      M.assigneeNotEligible,
    );
    expectDbError(
      await pgErrorOf(assignTask(pool, byOwner, leaver)),
      "23514",
      M.assigneeNotEligible,
    );
    await assignTask(pool, byOwner, boss);
    await assignTask(pool, byOwner, member);
    expectDbError(await pgErrorOf(assignTask(pool, byOwner, member)), "23505");
    expect(await ownershipViolations()).toEqual([]);
  });

  it("assignments start current, are never deleted or moved, and record one removal", async () => {
    const t = await insertTask(pool, projectId, boss);
    const other = await insertTask(pool, projectId, boss);
    expectDbError(
      await q(
        "insert into task_assignment (task_id, project_id, user_id, removed_at) values ($1, $2, $3, now())",
        [t, projectId, member],
      ),
      "23514",
      M.assignmentStartsRemoved,
    );
    const a = await assignTask(pool, t, member);
    expectDbError(
      await q("delete from task_assignment where id = $1", [a]),
      "42501",
      M.childDelete,
    );
    expectDbError(
      await q("update task_assignment set task_id = $2 where id = $1", [
        a,
        other,
      ]),
      "42501",
      M.childMove,
    );
    expectDbError(
      await q("update task_assignment set user_id = $2 where id = $1", [
        a,
        boss,
      ]),
      "42501",
      M.assignmentOnlyRemoval,
    );
    await pool.query(
      "update task_assignment set removed_at = now(), removed_by = $2 where id = $1",
      [a, boss],
    );
    expectDbError(
      await q("update task_assignment set removed_at = now() where id = $1", [
        a,
      ]),
      "42501",
      M.assignmentRemoved,
    );
    // A new period can start.
    await assignTask(pool, t, member);
  });
});

describe("team removal (checked at commit)", () => {
  it("needs the member's open tasks passed on and their assignments ended; closed tasks keep their owner", async () => {
    const open = await insertTask(pool, projectId, member);
    const done = await insertTask(pool, projectId, member);
    await completeTask(pool, done);
    const assigned = await insertTask(pool, projectId, boss);
    await assignTask(pool, assigned, member);

    const removeOnly = (c: PoolClient) =>
      c.query(
        "update project_assignment set removed_at = now(), removed_by = $3 where project_id = $1 and user_id = $2 and removed_at is null",
        [projectId, member, boss],
      );
    expectDbError(await tx(removeOnly), "23514", M.ownershipOwner);
    expectDbError(
      await tx(async (c) => {
        await removeOnly(c);
        await c.query("update task set owner_user_id = $2 where id = $1", [
          open,
          boss,
        ]);
      }),
      "23514",
      M.ownershipAssignee,
    );

    expect(
      await tx((c) => removeFromTeamSql(c, projectId, member, boss)),
    ).toBeNull();
    expect((await taskRow(open)).owner_user_id).toBe(boss);
    expect((await taskRow(done)).owner_user_id).toBe(member);
    expect(await currentAssignments(member)).toBe(0);
    expect(await ownershipViolations()).toEqual([]);
  });

  it("the project owner stays eligible after leaving the team", async () => {
    await joinTeam(pool, projectId, boss);
    const t = await insertTask(pool, projectId, boss);
    await assignTask(pool, t, boss);
    expect(
      await tx((c) => removeFromTeamSql(c, projectId, boss, boss)),
    ).toBeNull();
    expect((await taskRow(t)).owner_user_id).toBe(boss);
    expect(await currentAssignments(boss)).toBe(1);
    expect(await ownershipViolations()).toEqual([]);
  });
});

describe("project owner changes", () => {
  it("the previous owner keeps their tasks while on the team, otherwise the tasks pass to the new owner", async () => {
    // Previous owner on the team: keeps the task.
    await joinTeam(pool, projectId, boss);
    const kept = await insertTask(pool, projectId, boss);
    expect(
      await tx((c) => changeProjectOwnerSql(c, projectId, member, boss)),
    ).toBeNull();
    expect((await taskRow(kept)).owner_user_id).toBe(boss);

    // Previous owner not on the team: the change alone fails at commit.
    const p2 = await insertProject(pool, clientId, boss);
    const passed = await insertTask(pool, p2, boss);
    expectDbError(
      await q("update project set owner_user_id = $2 where id = $1", [
        p2,
        outsider,
      ]),
      "23514",
      M.ownershipOwner,
    );
    expect(
      await tx((c) => changeProjectOwnerSql(c, p2, outsider, boss)),
    ).toBeNull();
    expect((await taskRow(passed)).owner_user_id).toBe(outsider);
    expect(await projectOwner(p2)).toBe(outsider);
    expect(await ownershipViolations()).toEqual([]);
  });

  it("a project owner must be an active employee", async () => {
    const inactive = (
      await createEmployee("developer", { status: "inactive", name: "Gone" })
    ).id;
    expectDbError(
      await pgErrorOf(insertProject(pool, clientId, inactive)),
      "23514",
      M.projectOwnerActive,
    );
    expectDbError(
      await q("update project set owner_user_id = $2 where id = $1", [
        projectId,
        inactive,
      ]),
      "23514",
      M.projectOwnerActive,
    );
  });
});

describe("employee deactivation", () => {
  it("a project owner is deactivated only after their projects pass to an active replacement", async () => {
    const owner = await person("Owner To Leave");
    const replacement = await person("Replacement");
    const gone = (
      await createEmployee("developer", { status: "inactive", name: "Gone" })
    ).id;
    const p = await insertProject(pool, clientId, owner);
    await joinTeam(pool, p, member);
    const open = await insertTask(pool, p, owner);
    const done = await insertTask(pool, p, owner);
    await completeTask(pool, done);
    const memberTask = await insertTask(pool, p, member);
    await assignTask(pool, memberTask, owner);

    expectDbError(
      await pgErrorOf(deactivateRow(pool, owner)),
      "23514",
      M.employeeOwnsProjects,
    );
    expectDbError(
      await tx((c) => deactivateSql(c, owner, null, boss)),
      "23514",
      M.employeeOwnsProjects,
    );
    expectDbError(
      await tx((c) => deactivateSql(c, owner, gone, boss)),
      "23514",
      M.projectOwnerActive,
    );

    expect(
      await tx((c) => deactivateSql(c, owner, replacement, boss)),
    ).toBeNull();
    expect(await employeeStatus(owner)).toBe("inactive");
    expect(await projectOwner(p)).toBe(replacement);
    expect((await taskRow(open)).owner_user_id).toBe(replacement);
    expect((await taskRow(done)).owner_user_id).toBe(owner);
    expect((await taskRow(memberTask)).owner_user_id).toBe(member);
    expect(await currentAssignments(owner)).toBe(0);
    expect(await ownershipViolations()).toEqual([]);
  });

  it("without passing on open tasks or ending assignments, the deactivation fails at commit", async () => {
    await insertTask(pool, projectId, member);
    expectDbError(
      await pgErrorOf(deactivateRow(pool, member)),
      "23514",
      M.ownershipOwner,
    );

    const assignee = await person("Assignee");
    await joinTeam(pool, projectId, assignee);
    await assignTask(pool, await insertTask(pool, projectId, boss), assignee);
    expectDbError(
      await pgErrorOf(deactivateRow(pool, assignee)),
      "23514",
      M.ownershipAssignee,
    );

    expect(await tx((c) => deactivateSql(c, member, null, boss))).toBeNull();
    expect(await tx((c) => deactivateSql(c, assignee, null, boss))).toBeNull();
    expect(await ownershipViolations()).toEqual([]);
  });

  it("never changes an archived project, its tasks, owners or assignment history", async () => {
    const owner = await person("Archived Owner");
    const replacement = await person("Replacement");

    // An archived project owned by `owner`, with a current assignment of
    // `owner` on a completed task.
    const archived = await insertProject(pool, clientId, owner);
    await joinTeam(pool, archived, member);
    const old = await insertTask(pool, archived, member);
    await assignTask(pool, old, owner);
    await assignTask(pool, old, member);
    await completeTask(pool, old);
    await completeProject(pool, archived);
    await archiveProject(pool, archived);

    // A live project owned by `owner`.
    const live = await insertProject(pool, clientId, owner);
    const liveTask = await insertTask(pool, live, owner);
    await assignTask(pool, liveTask, owner);

    const before = await projectSnapshot(archived);
    expect(
      await tx((c) => deactivateSql(c, owner, replacement, boss)),
    ).toBeNull();
    expect(await projectSnapshot(archived)).toEqual(before);
    expect(await projectOwner(archived)).toBe(owner);

    expect(await projectOwner(live)).toBe(replacement);
    expect((await taskRow(liveTask)).owner_user_id).toBe(replacement);
    const { rows } = await pool.query<{ project_id: string }>(
      "select project_id from task_assignment where user_id = $1 and removed_at is null",
      [owner],
    );
    expect(rows.map((r) => r.project_id)).toEqual([archived]);
    expect(await ownershipViolations()).toEqual([]);
  });
});

describe("closed projects", () => {
  it("only the removal of an ineligible employee's assignment can be recorded", async () => {
    const t = await insertTask(pool, projectId, boss);
    const ta = await assignTask(pool, t, member);
    const tb = await assignTask(pool, t, boss);
    await completeTask(pool, t);
    await completeProject(pool, projectId);

    for (const id of [ta, tb]) {
      expectDbError(
        await q("update task_assignment set removed_at = now() where id = $1", [
          id,
        ]),
        "42501",
        M.closedProject,
      );
    }
    expect(
      await tx((c) => removeFromTeamSql(c, projectId, member, boss)),
    ).toBeNull();
    expect(await currentAssignments(member)).toBe(0);
    expect(await currentAssignments(boss)).toBe(1);

    // Deactivation ends assignments in a closed (not archived) project.
    const p2 = await insertProject(pool, clientId, boss);
    const leaver = await person("Leaver");
    await joinTeam(pool, p2, leaver);
    const t2 = await insertTask(pool, p2, boss);
    await assignTask(pool, t2, leaver);
    await completeTask(pool, t2);
    await completeProject(pool, p2);
    expect(await tx((c) => deactivateSql(c, leaver, null, boss))).toBeNull();
    expect(await currentAssignments(leaver)).toBe(0);
  });
});

describe("a project whose owner was deactivated while it was archived", () => {
  it("needs an active owner before tasks are created or reopened", async () => {
    const owner = await person("Legacy Owner");
    const p = await insertProject(pool, clientId, owner);
    const t = await insertTask(pool, p, owner);
    await completeTask(pool, t);
    await completeProject(pool, p);
    await archiveProject(pool, p);
    // Allowed: the only project the owner owns is archived.
    await deactivateRow(pool, owner);
    // A restore keeps the owner as it is; reopening does not check it.
    await restoreProject(pool, p);
    await reopenProject(pool, p);

    expectDbError(
      await pgErrorOf(insertTask(pool, p, boss)),
      "23514",
      M.projectOwnerInactive,
    );
    expectDbError(
      await pgErrorOf(reopenTask(pool, t)),
      "23514",
      M.projectOwnerInactive,
    );

    expect(await tx((c) => changeProjectOwnerSql(c, p, boss, boss))).toBeNull();
    await insertTask(pool, p, boss);
    // The task's own owner is inactive: it must pass to an eligible owner
    // (the service does this when reopening).
    expectDbError(
      await pgErrorOf(reopenTask(pool, t)),
      "23514",
      M.ownerNotEligible,
    );
    expect(
      await tx(async (c) => {
        await c.query("update task set owner_user_id = $2 where id = $1", [
          t,
          boss,
        ]);
        await reopenTask(c, t);
      }),
    ).toBeNull();
    expect(await ownershipViolations()).toEqual([]);
  });
});
