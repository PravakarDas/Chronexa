// Task lifecycle (T8, D7, C3): status changes, completion blockers (open
// subtasks, open predecessors), cancelling with the explicit subtask choice
// and count confirmation, reopening (open parent, owner transfer, ended
// assignments), status history with due-date snapshots, version checks,
// audit, permissions, scope and read-only projects. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  CLOSED_TO_CLOSED_MESSAGE,
  OPEN_PREDECESSORS_MESSAGE,
  OPEN_SUBTASKS_MESSAGE,
  PARENT_CLOSED_MESSAGE,
  SAME_STATUS_MESSAGE,
  HIDDEN_SUBTASKS_MESSAGE,
  SUBTASK_CHOICE_MESSAGE,
  SUBTASK_COUNT_CHANGED_MESSAGE,
  changeTaskStatus,
  taskStatusHistory,
} from "@/server/modules/tasks/lifecycle-service";
import { STALE_TASK_MESSAGE } from "@/server/modules/tasks/repository";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { PROJECT_ACTIONS } from "../../projects/tests/helpers";
import {
  addDependency,
  archiveProject,
  assignTask,
  cancelTask,
  completeProject,
  completeTask,
  deactivateRow,
  insertProject,
  insertTask,
  ownershipViolations,
  reopenProject,
  restoreProject,
} from "./helpers";
import {
  TASKS_ALL,
  auditOf,
  blob,
  currentAssignees,
  employeeWith,
  onTeam,
  serviceWorld,
  taskOf,
  tasksAt,
} from "./service-helpers";

let w: Awaited<ReturnType<typeof serviceWorld>>;

async function statusId(label: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "select id from task_status where label = $1",
    [label],
  );
  if (!rows[0]) throw new Error(`No status ${label}`);
  return rows[0].id;
}

/** Changes a task's status with its current version. */
async function move(
  actor = w.boss.actor,
  taskId: string,
  label: string,
  extra: Record<string, unknown> = {},
) {
  const t = await taskOf(taskId);
  return changeTaskStatus(actor, {
    taskId,
    expectedVersion: t.version,
    statusId: await statusId(label),
    ...extra,
  });
}

async function failure(
  p: Promise<unknown>,
): Promise<{
  code: string;
  message: string;
  details?: Record<string, unknown>;
}> {
  try {
    await p;
  } catch (e) {
    const err = e as {
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };
    return { code: err.code, message: err.message, details: err.details };
  }
  throw new Error("Expected a refusal");
}

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("status changes", () => {
  it("moves between open statuses, completes and reopens with audit and history", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-12-31",
    });
    const r1 = await move(w.boss.actor, id, "In Progress");
    expect(r1.action).toBe("task.status_changed");
    const r2 = await move(w.boss.actor, id, "Done");
    expect(r2.action).toBe("task.completed");
    let t = await taskOf(id);
    expect(t.statusCategory).toBe("completed");
    expect(t.completedAt).not.toBeNull();
    expect(t.completedBy).toBe(w.boss.user.id);
    const r3 = await move(w.boss.actor, id, "To Do");
    expect(r3.action).toBe("task.reopened");
    t = await taskOf(id);
    expect(t.completedAt).toBeNull();
    expect(t.statusCategory).toBe("open");

    const actions = (await auditOf("task", id)).map((e) => e.action);
    expect(actions).toEqual([
      "task.status_changed",
      "task.completed",
      "task.reopened",
    ]);
    const audit = await auditOf("task", id);
    expect(audit[1].before).toMatchObject({
      statusLabel: "In Progress",
      statusCategory: "open",
    });
    expect(audit[1].after).toMatchObject({
      statusLabel: "Done",
      statusCategory: "completed",
    });
  });

  it("records status history with the due date at each change", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id, {
      dueDate: "2026-12-20",
    });
    await move(w.boss.actor, id, "In Progress");
    await pool.query(
      "update task set due_date = '2027-01-10', updated_by = owner_user_id where id = $1",
      [id],
    );
    await move(w.boss.actor, id, "Done");
    const history = await taskStatusHistory(w.boss.actor, id);
    // Newest first: completion (due date then 2027-01-10), the move (2026-12-20), creation.
    expect(history.map((h) => h.toLabel)).toEqual([
      "Done",
      "In Progress",
      "To Do",
    ]);
    expect(history.map((h) => h.dueDate)).toEqual([
      "2027-01-10",
      "2026-12-20",
      "2026-12-20",
    ]);
    expect(history[0].fromLabel).toBe("In Progress");
    expect(history[0].changedByName).toBe(w.boss.user.name);
    expect(blob(history)).not.toContain("@");
  });

  it("refuses the same status, closed-to-closed and inactive or unknown statuses", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    expect((await failure(move(w.boss.actor, id, "To Do"))).message).toBe(
      SAME_STATUS_MESSAGE,
    );
    await move(w.boss.actor, id, "Done");
    expect((await failure(move(w.boss.actor, id, "Cancelled"))).message).toBe(
      CLOSED_TO_CLOSED_MESSAGE,
    );
    await pool.query(
      "update task_status set is_active = false where label = 'In Review'",
    );
    await move(w.boss.actor, id, "To Do");
    expect(await errorCode(move(w.boss.actor, id, "In Review"))).toBe(
      "CONFLICT",
    );
    const t = await taskOf(id);
    expect(
      await errorCode(
        changeTaskStatus(w.boss.actor, {
          taskId: id,
          expectedVersion: t.version,
          statusId: "00000000-0000-4000-8000-000000000000",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("refuses a stale version and changes nothing", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    const t = await taskOf(id);
    await move(w.boss.actor, id, "In Progress");
    const err = await failure(
      changeTaskStatus(w.boss.actor, {
        taskId: id,
        expectedVersion: t.version,
        statusId: await statusId("Done"),
      }),
    );
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: STALE_TASK_MESSAGE,
    });
    expect((await taskOf(id)).statusCategory).toBe("open");
  });
});

describe("completion blockers", () => {
  it("refuses completion while a subtask is open, at any depth", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const grandchild = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: child,
    });
    const err = await failure(move(w.boss.actor, parent, "Done"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: OPEN_SUBTASKS_MESSAGE,
    });
    expect(err.details).toMatchObject({ openSubtasks: 2 });
    await completeTask(pool, grandchild);
    await cancelTask(pool, child);
    await move(w.boss.actor, parent, "Done");
    expect((await taskOf(parent)).statusCategory).toBe("completed");
  });

  it("counts open subtasks under a cancelled subtask (kept open) as blockers", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const grandchild = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: child,
      status: "Blocked",
    });
    // Cancel the child and keep its subtask open.
    await move(w.boss.actor, child, "Cancelled", { subtasks: "keep" });
    expect((await taskOf(grandchild)).statusCategory).toBe("on_hold");
    const err = await failure(move(w.boss.actor, parent, "Done"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: OPEN_SUBTASKS_MESSAGE,
    });
    expect(err.details).toMatchObject({
      openSubtasks: 1,
      hiddenOpenSubtasks: false,
    });
    expect((await taskOf(parent)).statusCategory).toBe("open");
    await completeTask(pool, grandchild);
    await move(w.boss.actor, parent, "Done");
    expect((await taskOf(parent)).statusCategory).toBe("completed");
  });

  it("blocks on hidden subtasks but reports only the visible count and a flag", async () => {
    const narrow = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Narrow Owner",
    );
    await onTeam(w.projectId, narrow.user.id);
    const parent = await insertTask(pool, w.projectId, narrow.user.id);
    // The child belongs to someone else: invisible at the Own scope.
    const hidden = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const mine = await insertTask(pool, w.projectId, narrow.user.id, {
      parentId: hidden,
    });

    const err = await failure(move(narrow.actor, parent, "Done"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: OPEN_SUBTASKS_MESSAGE,
    });
    expect(err.details).toEqual({ openSubtasks: 1, hiddenOpenSubtasks: true });
    expect(JSON.stringify(err)).not.toContain(hidden);
    expect((await taskOf(parent)).statusCategory).toBe("open");

    // Only hidden subtasks open: the visible count is 0, completion still refused.
    await completeTask(pool, mine);
    const onlyHidden = await failure(move(narrow.actor, parent, "Done"));
    expect(onlyHidden.details).toEqual({
      openSubtasks: 0,
      hiddenOpenSubtasks: true,
    });

    // The boss sees every subtask: the real count, no flag.
    const full = await failure(move(w.boss.actor, parent, "Done"));
    expect(full.details).toEqual({
      openSubtasks: 1,
      hiddenOpenSubtasks: false,
    });
  });

  it("refuses completion while a predecessor is open (on hold counts as open)", async () => {
    const pred = await insertTask(pool, w.projectId, w.boss.user.id, {
      status: "Blocked",
    });
    const succ = await insertTask(pool, w.projectId, w.boss.user.id);
    await addDependency(pool, pred, succ);
    const err = await failure(move(w.boss.actor, succ, "Done"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: OPEN_PREDECESSORS_MESSAGE,
    });
    await cancelTask(pool, pred);
    await move(w.boss.actor, succ, "Done");
  });
});

describe("cancelling with open subtasks", () => {
  it("asks for a choice and changes nothing without one", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const err = await failure(move(w.boss.actor, parent, "Cancelled"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: SUBTASK_CHOICE_MESSAGE,
    });
    expect(err.details).toEqual({
      openSubtasks: 1,
      hiddenOpenSubtasks: false,
      needsChoice: true,
    });
    expect((await taskOf(parent)).statusCategory).toBe("open");
    expect((await taskOf(child)).statusCategory).toBe("open");
  });

  it("keeps subtasks open when asked", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const r = await move(w.boss.actor, parent, "Cancelled", {
      subtasks: "keep",
    });
    expect(r.cancelledSubtasks).toBe(0);
    expect((await taskOf(parent)).statusCategory).toBe("cancelled");
    expect((await taskOf(child)).statusCategory).toBe("open");
  });

  it("cancels every open descendant with the confirmed count, leaving closed ones", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const a = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const b = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: a,
      status: "Blocked",
    });
    const done = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    await completeTask(pool, done);

    const stale = await failure(
      move(w.boss.actor, parent, "Cancelled", {
        subtasks: "cancel",
        confirmedOpenSubtasks: 1,
      }),
    );
    expect(stale).toMatchObject({
      code: "CONFLICT",
      message: SUBTASK_COUNT_CHANGED_MESSAGE,
    });
    expect((await taskOf(a)).statusCategory).toBe("open");

    const r = await move(w.boss.actor, parent, "Cancelled", {
      subtasks: "cancel",
      confirmedOpenSubtasks: 2,
    });
    expect(r.cancelledSubtasks).toBe(2);
    for (const id of [parent, a, b])
      expect((await taskOf(id)).statusCategory).toBe("cancelled");
    expect((await taskOf(done)).statusCategory).toBe("completed");
    const cascade = (await auditOf("task", b)).at(-1);
    expect(cascade?.action).toBe("task.cancelled");
    expect(cascade?.after).toMatchObject({ cause: "parent_cancelled" });
  });

  it("never cancels subtasks the user cannot see: only keeping them is allowed", async () => {
    const narrow = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Narrow Canceller",
    );
    await onTeam(w.projectId, narrow.user.id);
    const parent = await insertTask(pool, w.projectId, narrow.user.id);
    const mine = await insertTask(pool, w.projectId, narrow.user.id, {
      parentId: parent,
    });
    const hidden = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });

    const ask = await failure(move(narrow.actor, parent, "Cancelled"));
    expect(ask).toMatchObject({
      code: "CONFLICT",
      message: SUBTASK_CHOICE_MESSAGE,
    });
    expect(ask.details).toEqual({
      openSubtasks: 1,
      hiddenOpenSubtasks: true,
      needsChoice: true,
    });

    // Neither the visible count nor the real count lets it cascade.
    for (const confirmedOpenSubtasks of [1, 2]) {
      const refused = await failure(
        move(narrow.actor, parent, "Cancelled", {
          subtasks: "cancel",
          confirmedOpenSubtasks,
        }),
      );
      expect(refused).toMatchObject({
        code: "CONFLICT",
        message: HIDDEN_SUBTASKS_MESSAGE,
      });
      expect(JSON.stringify(refused)).not.toContain(hidden);
    }
    for (const id of [parent, mine, hidden])
      expect((await taskOf(id)).statusCategory).toBe("open");

    await move(narrow.actor, parent, "Cancelled", { subtasks: "keep" });
    expect((await taskOf(parent)).statusCategory).toBe("cancelled");
    expect((await taskOf(mine)).statusCategory).toBe("open");
    expect((await taskOf(hidden)).statusCategory).toBe("open");
  });

  it("needs tasks.cancel to cancel", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    const noCancel = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL.filter(([k]) => k !== "tasks.cancel")],
      "No Cancel",
    );
    expect(await errorCode(move(noCancel.actor, id, "Cancelled"))).toBe(
      "FORBIDDEN",
    );
    expect(await errorCode(move(noCancel.actor, id, "In Progress"))).toBe("OK");
  });
});

describe("reopening", () => {
  it("refuses to reopen a subtask under a closed parent", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    await completeTask(pool, child);
    await completeTask(pool, parent);
    const err = await failure(move(w.boss.actor, child, "To Do"));
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: PARENT_CLOSED_MESSAGE,
    });
  });

  it("transfers an ineligible owner to the project owner and ends ineligible assignments", async () => {
    const dev = await employeeWith([], "Leaving Dev");
    await onTeam(w.projectId, dev.user.id);
    const id = await insertTask(pool, w.projectId, dev.user.id);
    await assignTask(pool, id, dev.user.id);
    await completeTask(pool, id);
    // The developer's team period ends. The task is closed, so its owner and
    // assignment stay as they were until it is reopened.
    await pool.query(
      "update project_assignment set removed_at = now(), removed_by = $3 where project_id = $1 and user_id = $2 and removed_at is null",
      [w.projectId, dev.user.id, w.boss.user.id],
    );
    expect(await currentAssignees(id)).toEqual([dev.user.id]);

    const r = await move(w.boss.actor, id, "In Progress");
    expect(r.ownerTransferred).toBe(true);
    expect(r.assignmentsEnded).toBe(1);
    expect((await taskOf(id)).ownerUserId).toBe(w.boss.user.id);
    expect(await currentAssignees(id)).toEqual([]);
    const actions = (await auditOf("task", id)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "task.reopened",
        "task.owner_transferred",
        "task.assignment_ended",
      ]),
    );
    expect(await ownershipViolations()).toEqual([]);
  });

  it("refuses to reopen while the project owner is inactive", async () => {
    // An older project with an inactive owner: close, archive, deactivate the
    // owner (archived projects do not block), restore and reopen.
    const owner = await employeeWith([], "Former Owner");
    const projectId = await insertProject(pool, w.clientId, owner.user.id);
    await onTeam(projectId, w.boss.user.id);
    const id = await insertTask(pool, projectId, w.boss.user.id);
    await completeTask(pool, id);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    await deactivateRow(pool, owner.user.id);
    await restoreProject(pool, projectId);
    await reopenProject(pool, projectId);
    expect(await errorCode(move(w.boss.actor, id, "To Do"))).toBe("CONFLICT");
    expect((await taskOf(id)).statusCategory).toBe("completed");
  });
});

describe("scope and read-only projects", () => {
  it("out-of-scope tasks are not found, exactly like missing ones", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    const outsider = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Outsider",
    );
    expect(await errorCode(move(outsider.actor, id, "In Progress"))).toBe(
      "NOT_FOUND",
    );
    expect(
      await errorCode(
        changeTaskStatus(outsider.actor, {
          taskId: "00000000-0000-4000-8000-000000000001",
          expectedVersion: 1,
          statusId: await statusId("Done"),
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(await errorCode(taskStatusHistory(outsider.actor, id))).toBe(
      "NOT_FOUND",
    );
  });

  it("tasks of completed and archived projects are read-only", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, id);
    await completeProject(pool, w.projectId);
    expect(await errorCode(move(w.boss.actor, id, "To Do"))).toBe("CONFLICT");
    await archiveProject(pool, w.projectId);
    expect(await errorCode(move(w.boss.actor, id, "To Do"))).toBe("CONFLICT");
    expect((await taskOf(id)).statusCategory).toBe("completed");
  });

  it("re-reads permissions on every request (revocation)", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL],
      "Revoked Dev",
    );
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    await pool.query(
      "delete from role_permission where role_id = $1 and permission_key = 'tasks.change_status'",
      [dev.roleId],
    );
    // The stale actor still carries the permission; the service re-reads it under lock.
    expect(await errorCode(move(dev.actor, id, "In Progress"))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(move(await actorOf(dev.user.id), id, "In Progress")),
    ).toBe("FORBIDDEN");
  });
});
