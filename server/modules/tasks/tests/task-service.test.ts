// Task create / edit / read / list (T6): defaults and codes, permissions and
// scope (C2), ownership on create and edit (C3), nesting (C1), milestones,
// date rules and warnings, read-only projects, inactive project owners,
// client privacy, search, filters, sorting and pagination, audit privacy,
// and a lock race with a team removal. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { archiveClient } from "@/server/modules/clients/client-service";
import {
  TASK_DB_MESSAGES,
  TASK_PAGE_SIZE,
} from "@/server/modules/tasks/constants";
import {
  changeMilestoneStatus,
  createMilestone,
} from "@/server/modules/tasks/milestone-service";
import {
  CREATOR_NOT_ELIGIBLE_MESSAGE,
  DUE_AFTER_DEADLINE_WARNING,
  DUE_AFTER_MILESTONE_WARNING,
  OWNER_NEEDS_ALL_MESSAGE,
  createTask,
  getTask,
  listTasks,
  updateTask,
} from "@/server/modules/tasks/task-service";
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
import { updateProject } from "../../projects/project-service";
import {
  archiveProject,
  assignTask,
  cancelTask,
  completeProject,
  completeTask,
  deactivateRow,
  insertTask,
  reopenProject,
  restoreProject,
} from "./helpers";
import {
  EVERYTHING,
  TASKS_ALL,
  auditOf,
  blob,
  employeeWith,
  makeProject,
  onTeam,
  serviceWorld,
  taskBoss,
  taskOf,
  tasksAt,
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

const SECRET = "Synthetic secret task description";

function newTask(over: Record<string, unknown> = {}, actor = w.boss.actor) {
  return createTask(actor, {
    projectId: w.projectId,
    name: "Synthetic Task",
    ...over,
  });
}

/** A team member of the boss's project with the given grants. */
async function member(
  grants: Parameters<typeof employeeWith>[0],
  name: string,
) {
  const e = await employeeWith(grants, name);
  await onTeam(w.projectId, e.user.id);
  return e;
}

describe("create", () => {
  it("starts in the default status, owned by the creator, with a TSK code; audited without description text", async () => {
    const r = await newTask({ description: SECRET, priority: "high" });
    expect(r.code).toMatch(/^TSK-\d{5,}$/);
    expect(r.version).toBe(1);
    expect(r.warnings).toEqual([]);
    const t = await taskOf(r.taskId);
    expect(t).toMatchObject({
      projectId: w.projectId,
      name: "Synthetic Task",
      description: SECRET,
      statusCategory: "open",
      priority: "high",
      ownerUserId: w.boss.user.id,
      visibility: "internal",
      parentTaskId: null,
      sortOrder: 10,
      createdBy: w.boss.user.id,
    });
    expect((await taskOf((await newTask()).taskId)).sortOrder).toBe(20);
    const [created] = await auditOf("task", r.taskId);
    expect(created).toMatchObject({
      action: "task.created",
      actorUserId: w.boss.user.id,
      after: {
        projectId: w.projectId,
        code: r.code,
        statusLabel: "To Do",
        ownerUserId: w.boss.user.id,
        descriptionChanged: true,
      },
    });
    expect(blob(created)).not.toContain(SECRET);
  });

  it("needs tasks.create and a visible project; out-of-scope and missing projects are not found", async () => {
    const viewer = await member(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
      ],
      "No Create",
    );
    expect(await errorCode(newTask({}, viewer.actor))).toBe("FORBIDDEN");
    const outsider = await employeeWith(
      withProjectScope(EVERYTHING, "assigned"),
      "Outsider",
    );
    expect(await errorCode(newTask({}, outsider.actor))).toBe("NOT_FOUND");
    expect(
      await errorCode(
        createTask(w.boss.actor, {
          projectId: "00000000-0000-4000-8000-000000000000",
          name: "X",
        }),
      ),
    ).toBe("NOT_FOUND");
    await setModuleEnabled(ctx.admin, { moduleKey: "tasks", enabled: false });
    expect(await errorCode(newTask())).toBe("MODULE_DISABLED");
  });

  it("is refused in completed, cancelled and archived projects", async () => {
    await completeProject(pool, w.projectId);
    await expect(newTask()).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/completed or cancelled/),
    });
    await archiveProject(pool, w.projectId);
    await expect(newTask()).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/archived/),
    });
  });

  it("the creator must be eligible; choosing another owner needs tasks.view at All", async () => {
    // All scope, but neither project owner nor team member.
    const admin = await taskBoss("All Scope Outsider");
    await expect(newTask({}, admin.actor)).rejects.toMatchObject({
      code: "CONFLICT",
      message: CREATOR_NOT_ELIGIBLE_MESSAGE,
    });
    // Choosing an eligible owner works at All.
    const dev = await member([], "Team Developer");
    const r = await newTask({ ownerUserId: dev.user.id }, admin.actor);
    expect((await taskOf(r.taskId)).ownerUserId).toBe(dev.user.id);
    // An ineligible chosen owner is refused (not on the team).
    const stranger = await employeeWith([], "Stranger");
    expect(await errorCode(newTask({ ownerUserId: stranger.user.id }))).toBe(
      "CONFLICT",
    );
    // Inactive team member: refused.
    const leaver = await member([], "Leaver");
    await deactivateRow(pool, leaver.user.id);
    expect(await errorCode(newTask({ ownerUserId: leaver.user.id }))).toBe(
      "CONFLICT",
    );

    // A team member with tasks.view at Assigned creates for themselves only.
    const assigned = await member(
      [...PROJECT_ACTIONS, ...tasksAt("assigned")],
      "Assigned Creator",
    );
    expect(
      (await taskOf((await newTask({}, assigned.actor)).taskId)).ownerUserId,
    ).toBe(assigned.user.id);
    await expect(
      newTask({ ownerUserId: dev.user.id }, assigned.actor),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: OWNER_NEEDS_ALL_MESSAGE,
    });
  });

  it("an older project whose owner is inactive refuses new tasks with the documented message", async () => {
    const owner = await taskBoss("Former Owner");
    const { projectId } = await makeProject(owner.actor);
    await onTeam(projectId, w.boss.user.id);
    // Close, archive, deactivate the owner (archived projects do not block),
    // restore and reopen: an older project with an inactive owner.
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    await deactivateRow(pool, owner.user.id);
    await restoreProject(pool, projectId);
    await reopenProject(pool, projectId);
    await expect(
      createTask(w.boss.actor, { projectId, name: "Refused" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: TASK_DB_MESSAGES.projectOwnerInactive,
    });
    // An active owner set by an authorised user unblocks it.
    const p = await pool.query<{ version: number }>(
      "select version from project where id = $1",
      [projectId],
    );
    await updateProject(w.boss.actor, {
      projectId,
      expectedVersion: p.rows[0].version,
      ownerUserId: w.boss.user.id,
    });
    expect(
      await errorCode(
        createTask(w.boss.actor, { projectId, name: "Now fine" }),
      ),
    ).toBe("OK");
  });

  it("a team removal committed while a create waits is seen: the create is refused", async () => {
    const dev = await member(
      [...PROJECT_ACTIONS, ...TASKS_ALL],
      "Racing Creator",
    );
    const a = await openConnection();
    await a.client.query("begin");
    await a.client.query(
      "update project_assignment set removed_at = now() where project_id = $1 and user_id = $2",
      [w.projectId, dev.user.id],
    );
    const pending = errorCode(newTask({ name: "Racing" }, dev.actor));
    await backendBlockedBy(a.pid);
    await a.client.query("commit");
    expect(await pending).toBe("CONFLICT");
    const { rows } = await pool.query(
      "select 1 from task where name = 'Racing'",
    );
    expect(rows).toHaveLength(0);
  });
});

describe("nesting (C1)", () => {
  it("subtasks stay in the parent's project, at most 10 levels, never under a closed task", async () => {
    let parent = (await newTask({ name: "Level 1" })).taskId;
    const chain = [parent];
    for (let level = 2; level <= 10; level += 1) {
      parent = (await newTask({ name: `Level ${level}`, parentTaskId: parent }))
        .taskId;
      chain.push(parent);
    }
    expect((await getTask(w.boss.actor, parent)).level).toBe(10);
    expect((await getTask(w.boss.actor, parent)).allowed.createSubtask).toBe(
      false,
    );
    await expect(
      newTask({ name: "Level 11", parentTaskId: parent }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Tasks can be nested at most 10 levels deep.",
    });

    const other = await makeProject(w.boss.actor, { clientId: w.clientId });
    const elsewhere = (
      await createTask(w.boss.actor, {
        projectId: other.projectId,
        name: "Other",
      })
    ).taskId;
    expect(await errorCode(newTask({ parentTaskId: elsewhere }))).toBe(
      "NOT_FOUND",
    );

    const done = (await newTask({ name: "Done parent" })).taskId;
    await completeTask(pool, done);
    await expect(newTask({ parentTaskId: done })).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/completed or cancelled task/),
    });
  });

  it("a parent the creator cannot see is not found", async () => {
    const hidden = (await newTask({ name: "Boss only" })).taskId;
    const own = await member(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Own Creator",
    );
    expect(await errorCode(newTask({ parentTaskId: hidden }, own.actor))).toBe(
      "NOT_FOUND",
    );
  });

  it("moves within the project without cycles and within the depth limit", async () => {
    const a = (await newTask({ name: "A" })).taskId;
    const b = (await newTask({ name: "B", parentTaskId: a })).taskId;
    const c = (await newTask({ name: "C", parentTaskId: b })).taskId;
    await expect(
      updateTask(w.boss.actor, {
        taskId: a,
        expectedVersion: 1,
        parentTaskId: c,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "A task cannot be moved under itself or one of its subtasks.",
    });
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: a,
          expectedVersion: 1,
          parentTaskId: a,
        }),
      ),
    ).toBe("CONFLICT");
    // Move C to the top level, then B under C.
    await updateTask(w.boss.actor, {
      taskId: c,
      expectedVersion: 1,
      parentTaskId: "",
    });
    expect((await taskOf(c)).parentTaskId).toBeNull();
    await updateTask(w.boss.actor, {
      taskId: b,
      expectedVersion: 1,
      parentTaskId: c,
    });
    expect((await taskOf(b)).parentTaskId).toBe(c);
    expect((await auditOf("task", b)).at(-1)).toMatchObject({
      action: "task.moved",
      before: { parentTaskId: a },
      after: { parentTaskId: c },
    });

    // A subtree of height 1 cannot move under a level-9 task.
    let deep = (await newTask({ name: "D1" })).taskId;
    for (let level = 2; level <= 9; level += 1) {
      deep = (await newTask({ name: `D${level}`, parentTaskId: deep })).taskId;
    }
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId: c,
          expectedVersion: 2,
          parentTaskId: deep,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await taskOf(c)).parentTaskId).toBeNull();
  });
});

describe("edit", () => {
  it("edits partially with optimistic locking; descriptions are markers only in the audit", async () => {
    const { taskId } = await newTask();
    const r = await updateTask(w.boss.actor, {
      taskId,
      expectedVersion: 1,
      name: "Renamed",
      description: SECRET,
      priority: "urgent",
      visibility: "client_visible",
    });
    expect(r).toEqual({ changed: true, version: 2, warnings: [] });
    expect(
      await updateTask(w.boss.actor, {
        taskId,
        expectedVersion: 2,
        name: "Renamed",
      }),
    ).toEqual({
      changed: false,
      version: 2,
      warnings: [],
    });
    expect(
      await errorCode(
        updateTask(w.boss.actor, { taskId, expectedVersion: 1, name: "Stale" }),
      ),
    ).toBe("CONFLICT");
    const entry = (await auditOf("task", taskId)).at(-1);
    expect(entry).toMatchObject({
      action: "task.updated",
      before: {
        name: "Synthetic Task",
        priority: "medium",
        visibility: "internal",
      },
      after: {
        name: "Renamed",
        priority: "urgent",
        visibility: "client_visible",
        descriptionChanged: true,
      },
    });
    expect(blob(await auditOf("task", taskId))).not.toContain(SECRET);
    // Without tasks.update: refused.
    const viewer = await member(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
      ],
      "Viewer",
    );
    expect(
      await errorCode(
        updateTask(viewer.actor, { taskId, expectedVersion: 2, name: "No" }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("checks dates together with the stored values and warns about late due dates", async () => {
    const { taskId } = await newTask({ startDate: "2027-03-10" });
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: 1,
          dueDate: "2027-03-09",
        }),
      ),
    ).toBe("VALIDATION");
    const p = await pool.query<{ version: number }>(
      "select version from project where id = $1",
      [w.projectId],
    );
    await updateProject(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: p.rows[0].version,
      deadline: "2027-03-31",
    });
    const { milestoneId } = await createMilestone(w.boss.actor, {
      projectId: w.projectId,
      name: "M",
      dueDate: "2027-03-15",
    });
    const r = await updateTask(w.boss.actor, {
      taskId,
      expectedVersion: 1,
      dueDate: "2027-04-01",
      milestoneId,
    });
    expect(r.warnings).toEqual([
      DUE_AFTER_MILESTONE_WARNING,
      DUE_AFTER_DEADLINE_WARNING,
    ]);
    expect((await taskOf(taskId)).dueDate).toBe("2027-04-01");
    expect((await getTask(w.boss.actor, taskId)).warnings).toHaveLength(2);
    const created = await newTask({ dueDate: "2027-03-20", milestoneId });
    expect(created.warnings).toEqual([DUE_AFTER_MILESTONE_WARNING]);
  });

  it("links only open milestones of the task's project", async () => {
    const { taskId } = await newTask();
    const { milestoneId } = await createMilestone(w.boss.actor, {
      projectId: w.projectId,
      name: "Closed",
    });
    await changeMilestoneStatus(w.boss.actor, {
      milestoneId,
      expectedVersion: 1,
      status: "completed",
    });
    await expect(
      updateTask(w.boss.actor, { taskId, expectedVersion: 1, milestoneId }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Tasks can only be linked to an open milestone.",
    });
    const other = await makeProject(w.boss.actor, { clientId: w.clientId });
    const foreign = await createMilestone(w.boss.actor, {
      projectId: other.projectId,
      name: "Foreign",
    });
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: 1,
          milestoneId: foreign.milestoneId,
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("changing the owner needs tasks.view at All and an eligible, open task", async () => {
    const { taskId } = await newTask();
    const dev = await member([], "New Owner");
    const assigned = await member(
      [...PROJECT_ACTIONS, ...tasksAt("assigned")],
      "Assigned Editor",
    );
    await expect(
      updateTask(assigned.actor, {
        taskId,
        expectedVersion: 1,
        ownerUserId: dev.user.id,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: OWNER_NEEDS_ALL_MESSAGE,
    });
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: 1,
          ownerUserId: "",
        }),
      ),
    ).toBe("CONFLICT");
    const stranger = await employeeWith([], "Not On Team");
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: 1,
          ownerUserId: stranger.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    await updateTask(w.boss.actor, {
      taskId,
      expectedVersion: 1,
      ownerUserId: dev.user.id,
    });
    expect((await taskOf(taskId)).ownerUserId).toBe(dev.user.id);
    expect((await auditOf("task", taskId)).at(-1)).toMatchObject({
      action: "task.owner_changed",
      before: { ownerUserId: w.boss.user.id, ownerName: w.boss.user.name },
      after: { ownerUserId: dev.user.id, ownerName: dev.user.name },
    });
    // Completed tasks keep their owner.
    await completeTask(pool, taskId);
    const v = (await taskOf(taskId)).version;
    expect(
      await errorCode(
        updateTask(w.boss.actor, {
          taskId,
          expectedVersion: v,
          ownerUserId: w.boss.user.id,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("tasks of completed and archived projects are read-only", async () => {
    const { taskId } = await newTask();
    await cancelTask(pool, taskId);
    await completeProject(pool, w.projectId);
    expect(
      await errorCode(
        updateTask(w.boss.actor, { taskId, expectedVersion: 2, name: "No" }),
      ),
    ).toBe("CONFLICT");
    expect((await getTask(w.boss.actor, taskId)).allowed).toMatchObject({
      update: false,
      createSubtask: false,
    });
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(
        updateTask(w.boss.actor, { taskId, expectedVersion: 2, name: "No" }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("read and client privacy", () => {
  it("out-of-scope tasks are not found; hidden clients and parents are not revealed", async () => {
    const parent = (await newTask({ name: "Parent" })).taskId;
    const own = await member(
      [
        ["projects.view", "all"],
        ["tasks.view", "own"],
        ["tasks.create", null],
      ],
      "Own Reader",
    );
    expect(await errorCode(getTask(own.actor, parent))).toBe("NOT_FOUND");
    const child = (
      await newTask({
        name: "Mine",
        parentTaskId: parent,
        ownerUserId: own.user.id,
      })
    ).taskId;
    const d = await getTask(own.actor, child);
    expect(d.parent).toBeNull();
    expect(d.parentHidden).toBe(true);
    expect(d.level).toBe(2);
    // No clients.view: the client is not named, and client search finds nothing.
    expect(d.client).toBeNull();
    const [{ name: clientName }] = (
      await pool.query<{ name: string }>(
        "select name from client where id = $1",
        [w.clientId],
      )
    ).rows;
    expect((await listTasks(own.actor, { search: clientName })).total).toBe(0);
    expect((await listTasks(w.boss.actor, { search: clientName })).total).toBe(
      2,
    );
    const boss = await getTask(w.boss.actor, parent);
    expect(boss.client?.id).toBe(w.clientId);
    expect(boss.subtasks.map((s) => s.id)).toEqual([child]);
    // Own viewer's list carries no client either.
    expect((await listTasks(own.actor)).rows.map((r) => r.client)).toEqual([
      null,
    ]);
  });

  it("tells that the client is archived, without naming a hidden client", async () => {
    const { taskId } = await newTask();
    const viewer = await member(
      [
        ["projects.view", "all"],
        ["tasks.view", "all"],
      ],
      "Archive Viewer",
    );
    expect((await getTask(viewer.actor, taskId)).clientArchived).toBe(false);
    await completeTask(pool, taskId);
    await completeProject(pool, w.projectId);
    await archiveClient(w.boss.actor, {
      clientId: w.clientId,
      expectedVersion: 1,
    });
    const d = await getTask(viewer.actor, taskId);
    expect(d.clientArchived).toBe(true);
    expect(d.project.archived).toBe(false);
    expect(d.client).toBeNull();
  });

  it("clients.view at a narrower scope still hides the client", async () => {
    const { taskId } = await newTask();
    const reader = await member(
      [
        ["projects.view", "all"],
        ["clients.view", "own"],
        ["tasks.view", "all"],
      ],
      "Narrow Client Reader",
    );
    expect((await getTask(reader.actor, taskId)).client).toBeNull();
  });

  it("flags overdue and due-soon tasks in the company timezone", async () => {
    const today = companyToday();
    const late = (await newTask({ dueDate: addDays(today, -1) })).taskId;
    const soon = (await newTask({ dueDate: addDays(today, 7) })).taskId;
    const later = (await newTask({ dueDate: addDays(today, 8) })).taskId;
    const lateDone = (await newTask({ dueDate: addDays(today, -1) })).taskId;
    await completeTask(pool, lateDone);
    expect((await getTask(w.boss.actor, late)).overdue).toBe(true);
    expect((await getTask(w.boss.actor, soon)).dueSoon).toBe(true);
    expect((await getTask(w.boss.actor, later)).dueSoon).toBe(false);
    expect((await getTask(w.boss.actor, lateDone)).overdue).toBe(false);
    expect(
      (await listTasks(w.boss.actor, { due: "overdue" })).rows.map((r) => r.id),
    ).toEqual([late]);
    expect(
      (await listTasks(w.boss.actor, { due: "soon" })).rows.map((r) => r.id),
    ).toEqual([soon]);
  });
});

describe("list", () => {
  it("applies the record scope, filters, archive filter, sorting and pagination", async () => {
    const dev = await member(
      [
        ["projects.view", "all"],
        ["tasks.view", "own"],
      ],
      "Own Lister",
    );
    const ids: string[] = [];
    for (let i = 0; i < TASK_PAGE_SIZE + 1; i += 1) {
      ids.push(
        (await newTask({ name: `Bulk ${String(i).padStart(2, "0")}` })).taskId,
      );
    }
    const mine = (
      await newTask({
        name: "Dev task",
        ownerUserId: dev.user.id,
        priority: "urgent",
      })
    ).taskId;
    await assignTask(pool, ids[0], dev.user.id);

    const all = await listTasks(w.boss.actor, { sort: "name", dir: "asc" });
    expect(all.total).toBe(TASK_PAGE_SIZE + 2);
    expect(all.rows).toHaveLength(TASK_PAGE_SIZE);
    expect(all.rows[0].name).toBe("Bulk 00");
    const page2 = await listTasks(w.boss.actor, {
      sort: "name",
      dir: "asc",
      page: 2,
    });
    expect(page2.rows.map((r) => r.name)).toEqual(["Bulk 25", "Dev task"]);

    expect((await listTasks(dev.actor)).rows.map((r) => r.id)).toEqual([mine]);
    expect(
      (await listTasks(w.boss.actor, { ownerUserId: dev.user.id })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([mine]);
    expect(
      (await listTasks(w.boss.actor, { assigneeUserId: dev.user.id })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([ids[0]]);
    expect((await listTasks(w.boss.actor, { priority: "urgent" })).total).toBe(
      1,
    );
    expect((await listTasks(w.boss.actor, { search: "dev TASK" })).total).toBe(
      1,
    );
    const code = (await taskOf(mine)).code;
    expect((await listTasks(w.boss.actor, { search: code })).rows[0].id).toBe(
      mine,
    );

    const sub = (await newTask({ name: "Sub", parentTaskId: mine })).taskId;
    expect(
      (await listTasks(w.boss.actor, { parentTaskId: mine })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([sub]);
    expect((await listTasks(w.boss.actor, { level: "top" })).total).toBe(
      TASK_PAGE_SIZE + 2,
    );
    await completeTask(pool, sub);
    expect(
      (await listTasks(w.boss.actor, { category: "completed" })).rows.map(
        (r) => r.id,
      ),
    ).toEqual([sub]);

    // Archived projects are hidden unless asked for.
    const other = await makeProject(w.boss.actor, { clientId: w.clientId });
    const archivedTask = (
      await createTask(w.boss.actor, {
        projectId: other.projectId,
        name: "Archived one",
      })
    ).taskId;
    await completeTask(pool, archivedTask);
    await completeProject(pool, other.projectId);
    await archiveProject(pool, other.projectId);
    expect(
      (await listTasks(w.boss.actor, { search: "Archived one" })).total,
    ).toBe(0);
    expect(
      (
        await listTasks(w.boss.actor, {
          search: "Archived one",
          archive: "archived",
        })
      ).rows[0],
    ).toMatchObject({
      id: archivedTask,
      archived: true,
    });
    expect(
      (
        await listTasks(w.boss.actor, {
          projectId: other.projectId,
          archive: "all",
        })
      ).total,
    ).toBe(1);
  });

  it("is limited by projects.view whatever the task scope (C2)", async () => {
    const t = await insertTask(pool, w.projectId, w.boss.user.id);
    const allTasks = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["tasks.view", "all"],
      ],
      "Narrow Projects",
    );
    expect((await listTasks(allTasks.actor)).total).toBe(0);
    expect(await errorCode(getTask(allTasks.actor, t))).toBe("NOT_FOUND");
    await onTeam(w.projectId, allTasks.user.id);
    expect((await listTasks(allTasks.actor)).rows.map((r) => r.id)).toEqual([
      t,
    ]);
  });
});
