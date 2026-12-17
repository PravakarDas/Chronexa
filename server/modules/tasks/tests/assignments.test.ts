// Task assignees (T7, D3): eligibility, "also add to the project team"
// (projects.manage_assignments), permissions and scope, closed tasks and
// read-only projects, assignment periods and audit, the assignee picker, and
// a lock race with a team removal. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  ADD_TO_TEAM_NEEDS_PERMISSION_MESSAGE,
  CLOSED_TASK_ASSIGN_MESSAGE,
  NOT_ON_TEAM_MESSAGE,
  assignTask,
  taskAssigneeOptions,
  unassignTask,
} from "@/server/modules/tasks/assignment-service";
import { getTask } from "@/server/modules/tasks/task-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import {
  PROJECT_ACTIONS,
  withProjectScope,
} from "../../projects/tests/helpers";
import {
  archiveProject,
  completeProject,
  completeTask,
  deactivateRow,
  insertTask,
  ownershipViolations,
  removeFromTeamSql,
} from "./helpers";
import {
  EVERYTHING,
  TASKS_ALL,
  auditOf,
  currentAssignees,
  employeeWith,
  onTeam,
  serviceWorld,
  tasksAt,
} from "./service-helpers";

let w: Awaited<ReturnType<typeof serviceWorld>>;
let taskId: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
  taskId = await insertTask(pool, w.projectId, w.boss.user.id);
});

afterEach(async () => {
  await releaseConnections();
});

async function teamMember(name: string) {
  const e = await employeeWith([], name);
  await onTeam(w.projectId, e.user.id);
  return e;
}

describe("eligibility", () => {
  it("assigns team members and the project owner; periods and audit entries", async () => {
    const dev = await teamMember("Assignee Dev");
    const r = await assignTask(w.boss.actor, { taskId, userId: dev.user.id });
    expect(r.addedToTeam).toBe(false);
    // The project owner need not be on the team.
    await assignTask(w.boss.actor, { taskId, userId: w.boss.user.id });
    expect(await currentAssignees(taskId)).toEqual(
      [dev.user.id, w.boss.user.id].sort(),
    );
    expect(
      await errorCode(
        assignTask(w.boss.actor, { taskId, userId: dev.user.id }),
      ),
    ).toBe("CONFLICT");

    const detail = await getTask(w.boss.actor, taskId);
    expect(detail.assignees.map((a) => a.name).sort()).toEqual(
      [dev.user.name, w.boss.user.name].sort(),
    );
    // Id and name only (no email or employment details).
    expect(Object.keys(detail.assignees[0]).sort()).toEqual([
      "active",
      "assignedAt",
      "assignmentId",
      "name",
      "userId",
    ]);

    await unassignTask(w.boss.actor, { taskId, assignmentId: r.assignmentId });
    expect(await currentAssignees(taskId)).toEqual([w.boss.user.id]);
    expect(
      await errorCode(
        unassignTask(w.boss.actor, { taskId, assignmentId: r.assignmentId }),
      ),
    ).toBe("CONFLICT");
    // Re-assigning starts a new period; the old one is kept.
    const again = await assignTask(w.boss.actor, {
      taskId,
      userId: dev.user.id,
    });
    expect(again.assignmentId).not.toBe(r.assignmentId);
    const { rows } = await pool.query(
      "select count(*)::int as n from task_assignment where task_id = $1 and user_id = $2",
      [taskId, dev.user.id],
    );
    expect(rows[0].n).toBe(2);

    const actions = (await auditOf("task", taskId)).map((e) => e.action);
    expect(actions).toEqual([
      "task.assigned",
      "task.assigned",
      "task.unassigned",
      "task.assigned",
    ]);
    const [first] = await auditOf("task", taskId);
    expect(first.after).toMatchObject({
      userId: dev.user.id,
      employeeName: dev.user.name,
    });
  });

  it("someone not on the team needs 'add to team', which needs projects.manage_assignments", async () => {
    const outsider = await employeeWith([], "Not Yet On Team");
    await expect(
      assignTask(w.boss.actor, { taskId, userId: outsider.user.id }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: NOT_ON_TEAM_MESSAGE,
      details: { notOnTeam: true, canAddToTeam: true },
    });
    const noTeamRights = await employeeWith(
      [
        ...PROJECT_ACTIONS.filter(([k]) => k !== "projects.manage_assignments"),
        ...TASKS_ALL,
      ],
      "No Team Rights",
    );
    await onTeam(w.projectId, noTeamRights.user.id);
    await expect(
      assignTask(noTeamRights.actor, {
        taskId,
        userId: outsider.user.id,
        addToTeam: true,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: ADD_TO_TEAM_NEEDS_PERMISSION_MESSAGE,
    });
    expect(await currentAssignees(taskId)).toEqual([]);

    const r = await assignTask(w.boss.actor, {
      taskId,
      userId: outsider.user.id,
      addToTeam: true,
    });
    expect(r.addedToTeam).toBe(true);
    const { rows } = await pool.query(
      "select count(*)::int as n from project_assignment where project_id = $1 and user_id = $2 and removed_at is null",
      [w.projectId, outsider.user.id],
    );
    expect(rows[0].n).toBe(1);
    expect((await auditOf("project", w.projectId)).at(-1)).toMatchObject({
      action: "project.assignment_added",
      after: { userId: outsider.user.id, via: "task_assignment" },
    });
  });

  it("inactive employees cannot be assigned, even with 'add to team'", async () => {
    const leaver = await teamMember("Inactive Member");
    await deactivateRow(pool, leaver.user.id);
    expect(
      await errorCode(
        assignTask(w.boss.actor, { taskId, userId: leaver.user.id }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        assignTask(w.boss.actor, {
          taskId,
          userId: leaver.user.id,
          addToTeam: true,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await currentAssignees(taskId)).toEqual([]);
  });
});

describe("permissions, scope and read-only records", () => {
  it("needs tasks.assign on a visible task", async () => {
    const dev = await teamMember("Target");
    const noAssign = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL.filter(([k]) => k !== "tasks.assign")],
      "No Assign",
    );
    expect(
      await errorCode(
        assignTask(noAssign.actor, { taskId, userId: dev.user.id }),
      ),
    ).toBe("FORBIDDEN");
    const outsider = await employeeWith(
      withProjectScope(EVERYTHING, "assigned"),
      "Scope Outsider",
    );
    expect(
      await errorCode(
        assignTask(outsider.actor, { taskId, userId: dev.user.id }),
      ),
    ).toBe("NOT_FOUND");
    const own = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Own Assigner",
    );
    await onTeam(w.projectId, own.user.id);
    expect(
      await errorCode(assignTask(own.actor, { taskId, userId: dev.user.id })),
    ).toBe("NOT_FOUND");
    expect(await errorCode(taskAssigneeOptions(own.actor, taskId))).toBe(
      "NOT_FOUND",
    );
  });

  it("closed tasks get no new assignees; closed and archived projects are read-only", async () => {
    const dev = await teamMember("Late Assignee");
    const a = await assignTask(w.boss.actor, { taskId, userId: dev.user.id });
    await completeTask(pool, taskId);
    await expect(
      assignTask(w.boss.actor, { taskId, userId: w.boss.user.id }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: CLOSED_TASK_ASSIGN_MESSAGE,
    });
    await completeProject(pool, w.projectId);
    expect(
      await errorCode(
        unassignTask(w.boss.actor, { taskId, assignmentId: a.assignmentId }),
      ),
    ).toBe("CONFLICT");
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(
        unassignTask(w.boss.actor, { taskId, assignmentId: a.assignmentId }),
      ),
    ).toBe("CONFLICT");
    expect(await currentAssignees(taskId)).toEqual([dev.user.id]);
  });
});

describe("picker", () => {
  it("lists the project owner and active team members; others only for team managers", async () => {
    const dev = await teamMember("Picker Member");
    const gone = await teamMember("Picker Gone");
    await deactivateRow(pool, gone.user.id);
    const outsider = await employeeWith([], "Picker Outsider");
    const options = await taskAssigneeOptions(w.boss.actor, taskId);
    const byId = new Map(options.map((o) => [o.value, o]));
    expect(byId.get(w.boss.user.id)).toEqual({
      value: w.boss.user.id,
      label: w.boss.user.name,
      notOnTeam: false,
    });
    expect(byId.get(dev.user.id)?.notOnTeam).toBe(false);
    expect(byId.get(outsider.user.id)?.notOnTeam).toBe(true);
    expect(byId.has(gone.user.id)).toBe(false);
    for (const o of options)
      expect(Object.keys(o).sort()).toEqual(["label", "notOnTeam", "value"]);

    const assigner = await employeeWith(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
        ["tasks.assign", null],
      ],
      "Plain Assigner",
    );
    const plain = await taskAssigneeOptions(assigner.actor, taskId);
    expect(plain.some((o) => o.value === outsider.user.id)).toBe(false);
  });
});

describe("concurrency", () => {
  it("a team removal committed while an assignment waits is seen: the assignment is refused", async () => {
    const dev = await teamMember("Racing Assignee");
    const a = await openConnection();
    await a.client.query("begin");
    await removeFromTeamSql(a.client, w.projectId, dev.user.id, w.boss.user.id);
    const pending = errorCode(
      assignTask(w.boss.actor, { taskId, userId: dev.user.id }),
    );
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    expect(await pending).toBe("CONFLICT");
    expect(await currentAssignees(taskId)).toEqual([]);
    expect(await ownershipViolations()).toEqual([]);
  });
});
