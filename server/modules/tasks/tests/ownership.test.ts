// Ownership consequences through the services (T7, C3): team removal
// (Projects removeAssignment), project owner change (Projects updateProject)
// and employee deactivation with a replacement project owner (Employees
// deactivateEmployee), the deactivation preview, the inactive-owner warning
// on older projects, audit entries with reasons, and service-level races of
// deactivation with project owner changes. The same rules at database level
// are in ownership-db.test.ts. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  deactivateEmployee,
  deactivationPreview,
} from "@/server/modules/employees/employee-service";
import { removeAssignment } from "@/server/modules/projects/assignment-service";
import {
  getProject,
  listProjects,
  updateProject,
} from "@/server/modules/projects/project-service";
import { TASK_DB_MESSAGES } from "@/server/modules/tasks/constants";
import {
  DEACTIVATION_RETRY_MESSAGE,
  REPLACEMENT_INACTIVE_MESSAGE,
} from "@/server/modules/tasks/ownership";
import { createTask } from "@/server/modules/tasks/task-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { withProjectScope } from "../../projects/tests/helpers";
import {
  archiveProject,
  assignTask,
  changeProjectOwnerSql,
  completeProject,
  completeTask,
  currentAssignments,
  deactivateRow,
  employeeStatus,
  insertProject,
  insertTask,
  joinTeam,
  ownershipViolations,
  projectOwner,
  projectSnapshot,
  reopenProject,
  restoreProject,
  taskRow,
} from "./helpers";
import {
  EVERYTHING,
  auditOf,
  auditWithAction,
  blob,
  currentAssignees,
  employeeWith,
  serviceWorld,
} from "./service-helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let w: Awaited<ReturnType<typeof serviceWorld>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

async function versionOf(table: "project" | "employee", id: string) {
  const col = table === "project" ? "id" : "user_id";
  const { rows } = await pool.query<{ version: number }>(
    `select version from ${table} where ${col} = $1`,
    [id],
  );
  return rows[0].version;
}

const HR: ReadonlyArray<readonly [string, null | "all"]> = [
  ["employees.view", "all"],
  ["employees.deactivate", null],
];

// ------------------------------------------------------------ team removal

describe("team removal (Projects)", () => {
  it("passes the member's open tasks to the project owner and ends their assignments", async () => {
    const dev = await employeeWith([], "Leaving Member");
    const teamRow = await joinTeam(pool, w.projectId, dev.user.id);
    const open = await insertTask(pool, w.projectId, dev.user.id, {
      name: "Open Work",
    });
    const held = await insertTask(pool, w.projectId, dev.user.id, {
      status: "Blocked",
    });
    const done = await insertTask(pool, w.projectId, dev.user.id, {
      name: "Done Work",
    });
    await completeTask(pool, done);
    const bossTask = await insertTask(pool, w.projectId, w.boss.user.id);
    await assignTask(pool, bossTask, dev.user.id);

    await removeAssignment(w.boss.actor, {
      projectId: w.projectId,
      assignmentId: teamRow,
    });

    expect((await taskRow(open)).owner_user_id).toBe(w.boss.user.id);
    expect((await taskRow(held)).owner_user_id).toBe(w.boss.user.id);
    // Completed and cancelled tasks keep their owner.
    expect((await taskRow(done)).owner_user_id).toBe(dev.user.id);
    expect(await currentAssignees(bossTask)).toEqual([]);
    expect(await ownershipViolations()).toEqual([]);

    const [transfer] = await auditOf("task", open);
    expect(transfer).toMatchObject({
      action: "task.owner_transferred",
      actorUserId: w.boss.user.id,
      before: { ownerUserId: dev.user.id, ownerName: dev.user.name },
      after: {
        ownerUserId: w.boss.user.id,
        ownerName: w.boss.user.name,
        reason: "team_removal",
      },
    });
    expect(await auditOf("task", done)).toEqual([]);
    expect(
      (await auditOf("task", bossTask)).map((e) => [e.action, e.after]),
    ).toEqual([["task.assignment_ended", { reason: "team_removal" }]]);
    // Id and name only.
    expect(blob(await auditOf("task", open))).not.toContain(dev.user.email);
  });

  it("the project owner keeps their tasks and assignments after leaving the team", async () => {
    const teamRow = await joinTeam(pool, w.projectId, w.boss.user.id);
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    await assignTask(pool, t, w.boss.user.id);
    await removeAssignment(w.boss.actor, {
      projectId: w.projectId,
      assignmentId: teamRow,
    });
    expect((await taskRow(t)).owner_user_id).toBe(w.boss.user.id);
    expect(await currentAssignees(t)).toEqual([w.boss.user.id]);
    expect(await auditOf("task", t)).toEqual([]);
  });

  it("only projects.manage_assignments is needed: the consequences follow the removal", async () => {
    const remover = await employeeWith(
      [
        ["projects.view", "all"],
        ["projects.manage_assignments", null],
      ],
      "Team Manager Only",
    );
    const dev = await employeeWith([], "Removed By Manager");
    const teamRow = await joinTeam(pool, w.projectId, dev.user.id);
    const t = await insertTask(pool, w.projectId, dev.user.id);
    await removeAssignment(remover.actor, {
      projectId: w.projectId,
      assignmentId: teamRow,
    });
    expect((await taskRow(t)).owner_user_id).toBe(w.boss.user.id);
    expect((await auditOf("task", t))[0].actorUserId).toBe(remover.user.id);
  });
});

// ------------------------------------------------------- project owner change

describe("project owner change (Projects)", () => {
  it("passes the previous owner's open tasks to the new owner when they are not on the team", async () => {
    const next = await employeeWith([], "New Project Owner");
    const open = await insertTask(pool, w.projectId, w.boss.user.id);
    const done = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, done);
    await assignTask(pool, open, w.boss.user.id);

    await updateProject(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: await versionOf("project", w.projectId),
      ownerUserId: next.user.id,
    });
    expect(await projectOwner(w.projectId)).toBe(next.user.id);
    expect((await taskRow(open)).owner_user_id).toBe(next.user.id);
    expect((await taskRow(done)).owner_user_id).toBe(w.boss.user.id);
    expect(await currentAssignees(open)).toEqual([]);
    expect(await ownershipViolations()).toEqual([]);
    expect(
      (await auditOf("task", open)).map((e) => [e.action, e.after]),
    ).toEqual([
      [
        "task.owner_transferred",
        {
          ownerUserId: next.user.id,
          ownerName: next.user.name,
          reason: "project_owner_changed",
        },
      ],
      ["task.assignment_ended", { reason: "project_owner_changed" }],
    ]);
  });

  it("a previous owner still on the team keeps their tasks and assignments", async () => {
    const next = await employeeWith([], "Second Owner");
    await joinTeam(pool, w.projectId, w.boss.user.id);
    const open = await insertTask(pool, w.projectId, w.boss.user.id);
    await assignTask(pool, open, w.boss.user.id);
    await updateProject(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: await versionOf("project", w.projectId),
      ownerUserId: next.user.id,
    });
    expect((await taskRow(open)).owner_user_id).toBe(w.boss.user.id);
    expect(await currentAssignees(open)).toEqual([w.boss.user.id]);
    expect(await auditOf("task", open)).toEqual([]);
  });

  it("an inactive new owner is refused and nothing changes", async () => {
    const gone = await employeeWith([], "Inactive Candidate");
    await deactivateRow(pool, gone.user.id);
    const open = await insertTask(pool, w.projectId, w.boss.user.id);
    const before = await projectSnapshot(w.projectId);
    expect(
      await errorCode(
        updateProject(w.boss.actor, {
          projectId: w.projectId,
          expectedVersion: await versionOf("project", w.projectId),
          ownerUserId: gone.user.id,
        }),
      ),
    ).not.toBe("OK");
    expect(await projectSnapshot(w.projectId)).toEqual(before);
    expect((await taskRow(open)).owner_user_id).toBe(w.boss.user.id);
  });
});

// ------------------------------------------------------- employee deactivation

/**
 * X ("Leaving Owner") owns P1 (open, closed and assigned work), works in the
 * boss's P2 (an open task and an assignment), holds an assignment in the
 * completed P4, and owned the archived P3 (with an assignment kept there).
 */
async function deactivationWorld() {
  const x = await employeeWith([], "Leaving Owner");
  const replacement = await employeeWith([], "Replacement Owner");
  const p1 = await insertProject(pool, w.clientId, x.user.id);
  const p1Open = await insertTask(pool, p1, x.user.id, { name: "P1 open" });
  const p1Done = await insertTask(pool, p1, x.user.id, { name: "P1 done" });
  await completeTask(pool, p1Done);
  await assignTask(pool, p1Open, x.user.id);

  const p2 = w.projectId;
  await joinTeam(pool, p2, x.user.id);
  const p2Own = await insertTask(pool, p2, x.user.id, { name: "P2 x-owned" });
  const p2Boss = await insertTask(pool, p2, w.boss.user.id, {
    name: "P2 boss-owned",
  });
  await assignTask(pool, p2Boss, x.user.id);

  const p3 = await insertProject(pool, w.clientId, x.user.id);
  const p3Task = await insertTask(pool, p3, x.user.id, { name: "P3 archived" });
  await assignTask(pool, p3Task, x.user.id);
  await completeTask(pool, p3Task);
  await completeProject(pool, p3);
  await archiveProject(pool, p3);

  const p4 = await insertProject(pool, w.clientId, w.boss.user.id);
  await joinTeam(pool, p4, x.user.id);
  const p4Task = await insertTask(pool, p4, w.boss.user.id, {
    name: "P4 closed",
  });
  await assignTask(pool, p4Task, x.user.id);
  await completeTask(pool, p4Task);
  await completeProject(pool, p4);

  return {
    x,
    replacement,
    p1,
    p1Open,
    p1Done,
    p2,
    p2Own,
    p2Boss,
    p3,
    p3Task,
    p4,
    p4Task,
  };
}

describe("employee deactivation (Employees)", () => {
  it("is refused while the employee owns projects and no replacement is given; nothing changes", async () => {
    const d = await deactivationWorld();
    const before = await Promise.all(
      [d.p1, d.p2, d.p3, d.p4].map(projectSnapshot),
    );
    await expect(
      deactivateEmployee(ctx.superAdmin, {
        employeeUserId: d.x.user.id,
        expectedVersion: await versionOf("employee", d.x.user.id),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: TASK_DB_MESSAGES.employeeOwnsProjects,
      details: { needsReplacement: true },
    });
    expect(
      await Promise.all([d.p1, d.p2, d.p3, d.p4].map(projectSnapshot)),
    ).toEqual(before);
    expect(await employeeStatus(d.x.user.id)).toBe("active");
  });

  it("with an active replacement: owned projects and open tasks pass on, assignments end, archived projects untouched", async () => {
    const d = await deactivationWorld();
    const archived = await projectSnapshot(d.p3);
    const res = await deactivateEmployee(ctx.superAdmin, {
      employeeUserId: d.x.user.id,
      expectedVersion: await versionOf("employee", d.x.user.id),
      replacementOwnerUserId: d.replacement.user.id,
    });
    expect(res.projectsTransferred).toBe(1);
    expect(await employeeStatus(d.x.user.id)).toBe("inactive");

    expect(await projectOwner(d.p1)).toBe(d.replacement.user.id);
    expect((await taskRow(d.p1Open)).owner_user_id).toBe(d.replacement.user.id);
    expect((await taskRow(d.p1Done)).owner_user_id).toBe(d.x.user.id);
    expect((await taskRow(d.p2Own)).owner_user_id).toBe(w.boss.user.id);
    expect(await currentAssignees(d.p1Open)).toEqual([]);
    expect(await currentAssignees(d.p2Boss)).toEqual([]);
    // Closed, non-archived project: the assignment ends too.
    expect(await currentAssignees(d.p4Task)).toEqual([]);
    // Archived project: owner, tasks and assignment history unchanged.
    expect(await projectSnapshot(d.p3)).toEqual(archived);
    expect(await projectOwner(d.p3)).toBe(d.x.user.id);
    expect(await currentAssignments(d.x.user.id)).toBe(1);
    expect(await ownershipViolations()).toEqual([]);

    const ownerChanges = await auditWithAction("project.owner_changed");
    expect(ownerChanges).toHaveLength(1);
    expect(ownerChanges[0]).toMatchObject({
      entityId: d.p1,
      actorUserId: ctx.superAdmin.userId,
      before: { ownerUserId: d.x.user.id, ownerName: d.x.user.name },
      after: {
        ownerUserId: d.replacement.user.id,
        ownerName: d.replacement.user.name,
        reason: "employee_deactivated",
      },
    });
    const transfers = await auditWithAction("task.owner_transferred");
    expect(transfers.map((e) => e.entityId).sort()).toEqual(
      [d.p1Open, d.p2Own].sort(),
    );
    for (const e of transfers)
      expect(e.after).toMatchObject({ reason: "employee_deactivated" });
    const ended = await auditWithAction("task.assignment_ended");
    expect(ended.map((e) => e.entityId).sort()).toEqual(
      [d.p1Open, d.p2Boss, d.p4Task].sort(),
    );
    for (const e of ended)
      expect(e.after).toEqual({ reason: "employee_deactivated" });
    const [deactivated] = await auditOf("employee", d.x.user.id);
    expect(deactivated.after).toMatchObject({
      status: "inactive",
      projectsTransferred: 1,
      replacementOwnerUserId: d.replacement.user.id,
    });
    expect(blob([ownerChanges, transfers, ended])).not.toContain(
      d.x.user.email,
    );
  });

  it("refuses an inactive replacement or the employee themself; nothing changes", async () => {
    const d = await deactivationWorld();
    await deactivateRow(pool, d.replacement.user.id);
    const before = await projectSnapshot(d.p1);
    const version = await versionOf("employee", d.x.user.id);
    await expect(
      deactivateEmployee(ctx.superAdmin, {
        employeeUserId: d.x.user.id,
        expectedVersion: version,
        replacementOwnerUserId: d.replacement.user.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: REPLACEMENT_INACTIVE_MESSAGE,
    });
    expect(
      await errorCode(
        deactivateEmployee(ctx.superAdmin, {
          employeeUserId: d.x.user.id,
          expectedVersion: version,
          replacementOwnerUserId: d.x.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await projectSnapshot(d.p1)).toEqual(before);
    expect(await employeeStatus(d.x.user.id)).toBe("active");
  });

  it("choosing a replacement needs projects.update with projects.view at All", async () => {
    const d = await deactivationWorld();
    const hr = await employeeWith(HR, "Plain HR");
    const before = await projectSnapshot(d.p1);
    await expect(
      deactivateEmployee(hr.actor, {
        employeeUserId: d.x.user.id,
        expectedVersion: await versionOf("employee", d.x.user.id),
        replacementOwnerUserId: d.replacement.user.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: TASK_DB_MESSAGES.employeeOwnsProjects,
    });
    expect(await projectSnapshot(d.p1)).toEqual(before);
    expect(await employeeStatus(d.x.user.id)).toBe("active");
  });

  it("an employee who owns no projects is deactivated with employees.deactivate alone; their work passes on", async () => {
    const hr = await employeeWith(HR, "Plain HR");
    const dev = await employeeWith([], "Plain Member");
    await joinTeam(pool, w.projectId, dev.user.id);
    const t = await insertTask(pool, w.projectId, dev.user.id);
    await deactivateEmployee(hr.actor, {
      employeeUserId: dev.user.id,
      expectedVersion: await versionOf("employee", dev.user.id),
    });
    expect((await taskRow(t)).owner_user_id).toBe(w.boss.user.id);
    expect((await auditOf("task", t))[0]).toMatchObject({
      action: "task.owner_transferred",
      actorUserId: hr.user.id,
      after: { reason: "employee_deactivated" },
    });
    expect(await ownershipViolations()).toEqual([]);
  });

  it("the preview shows counts only to viewers allowed to see them", async () => {
    const d = await deactivationWorld();
    const full = await deactivationPreview(ctx.superAdmin, d.x.user.id);
    expect(full).toMatchObject({
      needsReplacement: true,
      canChooseReplacement: true,
      ownedProjects: 1,
      tasks: { openTasks: 2, currentAssignments: 3 },
    });
    expect(
      full.replacementOptions.some((o) => o.value === d.replacement.user.id),
    ).toBe(true);
    expect(full.replacementOptions.some((o) => o.value === d.x.user.id)).toBe(
      false,
    );
    for (const o of full.replacementOptions)
      expect(Object.keys(o).sort()).toEqual(["label", "value"]);

    const hr = await employeeWith(HR, "Preview HR");
    const narrow = await deactivationPreview(hr.actor, d.x.user.id);
    expect(narrow).toEqual({
      needsReplacement: true,
      canChooseReplacement: false,
      replacementOptions: [],
    });
  });
});

// ------------------------------------------- older projects with inactive owners

describe("older projects with an inactive owner", () => {
  async function olderProject() {
    const owner = await employeeWith([], "Former Owner");
    const projectId = await insertProject(pool, w.clientId, owner.user.id);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    await deactivateRow(pool, owner.user.id);
    await restoreProject(pool, projectId);
    await reopenProject(pool, projectId);
    return projectId;
  }

  it("blocks task creation and warns All-scope viewers on the project and the list", async () => {
    const projectId = await olderProject();
    await expect(
      createTask(w.boss.actor, { projectId, name: "Blocked" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: TASK_DB_MESSAGES.projectOwnerInactive,
    });
    expect((await getProject(w.boss.actor, projectId)).ownerWarning).toBe(true);
    expect((await listProjects(w.boss.actor, {})).inactiveOwnerCount).toBe(1);

    const member = await employeeWith(
      withProjectScope(EVERYTHING, "assigned"),
      "Assigned Viewer",
    );
    await joinTeam(pool, projectId, member.user.id);
    expect((await getProject(member.actor, projectId)).ownerWarning).toBe(
      false,
    );
    expect(
      (await listProjects(member.actor, {})).inactiveOwnerCount,
    ).toBeUndefined();
  });
});

// ------------------------------------------------------------------- races

describe("deactivation racing a project owner change", () => {
  it("an owner change committed first: the deactivation then needs no replacement for that project", async () => {
    const x = await employeeWith([], "Racing Owner");
    const next = await employeeWith([], "Incoming Owner");
    const p1 = await insertProject(pool, w.clientId, x.user.id);
    const t = await insertTask(pool, p1, x.user.id);

    const a = await openConnection();
    await a.client.query("begin");
    await changeProjectOwnerSql(a.client, p1, next.user.id, w.boss.user.id);
    const pending = deactivateEmployee(ctx.superAdmin, {
      employeeUserId: x.user.id,
      expectedVersion: await versionOf("employee", x.user.id),
      replacementOwnerUserId: w.boss.user.id,
    });
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    const res = await pending;
    expect(res.projectsTransferred).toBe(0);
    expect(await projectOwner(p1)).toBe(next.user.id);
    expect((await taskRow(t)).owner_user_id).toBe(next.user.id);
    expect(await employeeStatus(x.user.id)).toBe("inactive");
    expect(await ownershipViolations()).toEqual([]);
  });

  it("a project passed to the employee while the deactivation waits: refused, retry, nothing changed", async () => {
    const x = await employeeWith([], "Soon Owner");
    await joinTeam(pool, w.projectId, x.user.id);
    const t = await insertTask(pool, w.projectId, x.user.id);

    const a = await openConnection();
    await a.client.query("begin");
    await changeProjectOwnerSql(
      a.client,
      w.projectId,
      x.user.id,
      w.boss.user.id,
    );
    const pending = deactivateEmployee(ctx.superAdmin, {
      employeeUserId: x.user.id,
      expectedVersion: await versionOf("employee", x.user.id),
    });
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    await expect(pending).rejects.toMatchObject({
      code: "CONFLICT",
      message: DEACTIVATION_RETRY_MESSAGE,
    });
    expect(await employeeStatus(x.user.id)).toBe("active");
    expect(await projectOwner(w.projectId)).toBe(x.user.id);
    expect((await taskRow(t)).owner_user_id).toBe(x.user.id);
    expect(await ownershipViolations()).toEqual([]);
  });
});
