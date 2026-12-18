// Task and milestone activity and audit privacy (T10): the Activity tabs
// need tasks.view_activity and the record inside both scopes (missing and
// out of scope are the same not-found); description and comment text never
// appear (change markers only); project, parent, predecessor and milestone
// ids are removed for readers who cannot see them; no e-mail addresses;
// the global audit log and its CSV apply the same record scope. Synthetic
// data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  exportAuditCsv,
  listAuditEntries,
} from "@/server/modules/audit/service";
import {
  listMilestoneActivity,
  listTaskActivity,
} from "@/server/modules/tasks/activity-service";
import {
  addComment,
  editComment,
} from "@/server/modules/tasks/comment-service";
import { addDependency } from "@/server/modules/tasks/dependency-service";
import { createTask, updateTask } from "@/server/modules/tasks/task-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  PROJECT_ACTIONS,
  withProjectScope,
} from "../../projects/tests/helpers";
import { insertMilestone, insertTask } from "./helpers";
import {
  EVERYTHING,
  TASKS_ALL,
  blob,
  employeeWith,
  makeProject,
  onTeam,
  taskOf,
  tasksAt,
} from "./service-helpers";

const SECRET_DESCRIPTION = "Synthetic secret description 7f3a";
const SECRET_COMMENT = "Synthetic secret comment 91bd";

// The audit log readers of these tests: list (audit.view) and CSV export
// (audit.export needs audit.view).
const AUDIT_READ = [
  ["audit.view", "all"],
  ["audit.export", "all"],
] as const;

/**
 * The project owner. TASKS_ALL holds the T3 task actions only: tasks.comment
 * is granted explicitly (it is never implied).
 */
async function activityWorld() {
  const boss = await employeeWith(
    [...EVERYTHING, ["tasks.comment", null] as const],
    "Activity Boss",
  );
  const { projectId, clientId } = await makeProject(boss.actor);
  return { boss, projectId, clientId };
}

let w: Awaited<ReturnType<typeof activityWorld>>;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await activityWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("task activity", () => {
  it("shows changes with markers only: no description or comment text, no e-mail", async () => {
    const { taskId } = await createTask(w.boss.actor, {
      projectId: w.projectId,
      name: "Activity Task",
      description: SECRET_DESCRIPTION,
    });
    const t = await taskOf(taskId);
    await updateTask(w.boss.actor, {
      taskId,
      expectedVersion: t.version,
      description: `${SECRET_DESCRIPTION} v2`,
    });
    const { commentId } = await addComment(w.boss.actor, {
      taskId,
      body: SECRET_COMMENT,
    });
    await editComment(w.boss.actor, {
      commentId,
      expectedVersion: 1,
      body: `${SECRET_COMMENT} v2`,
    });

    const page = await listTaskActivity(w.boss.actor, { taskId });
    const actions = page.rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "task.created",
        "task.updated",
        "task.comment_added",
        "task.comment_edited",
      ]),
    );
    const text = blob(page);
    expect(text).not.toContain(SECRET_DESCRIPTION);
    expect(text).not.toContain(SECRET_COMMENT);
    expect(text).not.toContain("@");
    expect(text).toContain("descriptionChanged");

    // Nothing in the stored log either.
    const { rows } = await pool.query<{ t: string }>(
      "select (before::text || after::text) as t from audit_log",
    );
    expect(blob(rows)).not.toContain(SECRET_DESCRIPTION);
    expect(blob(rows)).not.toContain(SECRET_COMMENT);
  });

  it("needs view_activity and both scopes; missing and out of scope are the same not-found", async () => {
    const id = await insertTask(pool, w.projectId, w.boss.user.id);
    const noActivity = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ...TASKS_ALL.filter(([k]) => k !== "tasks.view_activity"),
      ],
      "No Activity",
    );
    expect(
      await errorCode(listTaskActivity(noActivity.actor, { taskId: id })),
    ).toBe("FORBIDDEN");

    // View at All, activity only on own tasks: someone else's task is not found.
    const narrow = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ...TASKS_ALL.map(
          ([k, s]) => [k, k === "tasks.view_activity" ? "own" : s] as const,
        ),
      ],
      "Narrow Activity",
    );
    expect(
      await errorCode(listTaskActivity(narrow.actor, { taskId: id })),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        listTaskActivity(narrow.actor, {
          taskId: "00000000-0000-4000-8000-000000000002",
        }),
      ),
    ).toBe("NOT_FOUND");
    await onTeam(w.projectId, narrow.user.id);
    const own = await insertTask(pool, w.projectId, narrow.user.id);
    expect(
      await errorCode(listTaskActivity(narrow.actor, { taskId: own })),
    ).toBe("OK");
  });

  it("removes references to tasks and projects the reader cannot see", async () => {
    const dev = await employeeWith(
      [...withProjectScope(PROJECT_ACTIONS, "assigned"), ...tasksAt("own")],
      "Ref Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const hidden = await insertTask(pool, w.projectId, w.boss.user.id);
    const mine = await insertTask(pool, w.projectId, dev.user.id);
    await addDependency(w.boss.actor, {
      taskId: mine,
      predecessorTaskId: hidden,
    });

    const page = await listTaskActivity(dev.actor, { taskId: mine });
    const added = page.rows.find((r) => r.action === "task.dependency_added");
    expect(added).toBeDefined();
    expect(added?.after).not.toHaveProperty("predecessorTaskId");
    expect(blob(page)).not.toContain(hidden);

    // The boss sees the reference.
    const full = await listTaskActivity(w.boss.actor, { taskId: mine });
    expect(
      full.rows.find((r) => r.action === "task.dependency_added")?.after,
    ).toMatchObject({
      predecessorTaskId: hidden,
    });
  });
});

describe("milestone activity", () => {
  it("is visible only with tasks.view_activity and a visible project", async () => {
    const m = await insertMilestone(pool, w.projectId);
    expect(
      await errorCode(listMilestoneActivity(w.boss.actor, { milestoneId: m })),
    ).toBe("OK");
    const stranger = await employeeWith(
      [...withProjectScope(PROJECT_ACTIONS, "own"), ...TASKS_ALL],
      "Stranger",
    );
    expect(
      await errorCode(
        listMilestoneActivity(stranger.actor, { milestoneId: m }),
      ),
    ).toBe("NOT_FOUND");
    const noActivity = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ...TASKS_ALL.filter(([k]) => k !== "tasks.view_activity"),
      ],
      "No Milestone Activity",
    );
    expect(
      await errorCode(
        listMilestoneActivity(noActivity.actor, { milestoneId: m }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("global audit log and CSV", () => {
  it("apply the task record scope and redact project ids and descriptions", async () => {
    const { taskId } = await createTask(w.boss.actor, {
      projectId: w.projectId,
      name: "Global Audit Task",
      description: SECRET_DESCRIPTION,
    });
    // An auditor with audit.view who cannot see this project's tasks.
    const auditor = await employeeWith(
      [
        ...AUDIT_READ,
        ...withProjectScope(PROJECT_ACTIONS, "own"),
        ...tasksAt("own"),
      ],
      "Auditor",
    );
    const list = await listAuditEntries(auditor.actor, { entityType: "task" });
    expect(list.rows.map((r) => r.entityId)).not.toContain(taskId);
    const csv = await exportAuditCsv(auditor.actor, {});
    expect(csv.csv).not.toContain(taskId);
    expect(csv.csv).not.toContain(SECRET_DESCRIPTION);

    // A full auditor sees the entry, still without the description text.
    const full = await employeeWith(
      [...AUDIT_READ, ...EVERYTHING],
      "Full Auditor",
    );
    const all = await listAuditEntries(full.actor, {
      entityType: "task",
      entityId: taskId,
    });
    expect(all.rows.map((r) => r.action)).toContain("task.created");
    expect(blob(all)).not.toContain(SECRET_DESCRIPTION);
    const fullCsv = await exportAuditCsv(full.actor, { entityId: taskId });
    expect(fullCsv.csv).not.toContain(SECRET_DESCRIPTION);
  });

  it("hide task entries of projects outside the reader's projects.view scope, even with tasks.view at All", async () => {
    // The task scope always includes the project scope (C2).
    const { taskId } = await createTask(w.boss.actor, {
      projectId: w.projectId,
      name: "Scoped Entry",
    });
    const tasksAll = await employeeWith(
      [
        ...AUDIT_READ,
        ...withProjectScope(PROJECT_ACTIONS, "own"),
        ...TASKS_ALL,
      ],
      "Tasks All Projects Own",
    );
    const list = await listAuditEntries(tasksAll.actor, { entityType: "task" });
    expect(list.rows.map((r) => r.entityId)).not.toContain(taskId);
    const csv = await exportAuditCsv(tasksAll.actor, { entityType: "task" });
    expect(csv.csv).not.toContain(taskId);
  });
});
