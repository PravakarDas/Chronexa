// Bulk task operations (T14): status, priority, assignee and milestone for
// up to 100 tasks; every task checked under lock with the single-task
// rules; all or nothing (one refusal rolls everything back); one audit
// entry per changed task; mixed scope and partial permissions; the version
// of every selected task checked under lock (one stale task refuses
// everything); deadlock-free lock order under concurrency. Synthetic data
// only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  BULK_ONE_PROJECT_MESSAGE,
  BULK_STALE_MESSAGE,
  bulkAssign,
  bulkChangeMilestone,
  bulkChangePriority,
  bulkChangeStatus,
} from "@/server/modules/tasks/bulk-service";
import { BULK_TASK_LIMIT } from "@/server/modules/tasks/constants";
import { changeTaskStatus } from "@/server/modules/tasks/lifecycle-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  backendBlockedBy,
  openConnection,
  releaseConnections,
} from "@/test/locks";
import { PROJECT_ACTIONS } from "../../projects/tests/helpers";
import {
  addDependency,
  completeProject,
  completeTask,
  insertMilestone,
  insertTask,
  setTaskStatus,
} from "./helpers";
import {
  TASKS_ALL,
  auditOf,
  auditWithAction,
  currentAssignees,
  employeeWith,
  makeProject,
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
  return rows[0].id;
}

async function refusal(p: Promise<unknown>) {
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

/**
 * The selection as the UI sends it: each task with its current version
 * (version 1 for ids that do not exist).
 */
async function sel(ids: readonly string[]) {
  const { rows } = await pool.query<{ id: string; version: number }>(
    "select id, version from task where id = any($1::uuid[])",
    [ids],
  );
  const v = new Map(rows.map((r) => [r.id, r.version]));
  return ids.map((taskId) => ({ taskId, expectedVersion: v.get(taskId) ?? 1 }));
}

/** Another user's edit: bumps the task's version (plain SQL). */
async function touch(id: string) {
  await pool.query(
    "update task set name = name || ' (edited)', version = version + 1, updated_by = owner_user_id where id = $1",
    [id],
  );
}

async function tasks(
  n: number,
  projectId = w.projectId,
  owner = w.boss.user.id,
) {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1)
    ids.push(await insertTask(pool, projectId, owner));
  return ids;
}

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("bulk changes", () => {
  it("changes status with one audit entry per changed task, skipping unchanged ones", async () => {
    const [a, b, c] = await tasks(3);
    const inProgress = await statusId("In Progress");
    await pool.query(
      "update task set status_id = $2, version = version + 1, updated_by = owner_user_id where id = $1",
      [c, inProgress],
    );
    const r = await bulkChangeStatus(w.boss.actor, {
      tasks: await sel([a, b, c]),
      statusId: inProgress,
    });
    expect(r).toEqual({ changed: 2, unchanged: 1 });
    for (const id of [a, b, c])
      expect((await taskOf(id)).statusId).toBe(inProgress);
    expect(await auditOf("task", a)).toHaveLength(1);
    expect(await auditOf("task", c)).toHaveLength(0);
  });

  it("changes priority and milestone, and assigns", async () => {
    const [a, b] = await tasks(2);
    expect(
      await bulkChangePriority(w.boss.actor, {
        tasks: await sel([a, b]),
        priority: "urgent",
      }),
    ).toEqual({
      changed: 2,
      unchanged: 0,
    });
    expect((await taskOf(a)).priority).toBe("urgent");

    const m = await insertMilestone(pool, w.projectId);
    await bulkChangeMilestone(w.boss.actor, {
      tasks: await sel([a, b]),
      milestoneId: m,
    });
    expect((await taskOf(b)).milestoneId).toBe(m);
    await bulkChangeMilestone(w.boss.actor, {
      tasks: await sel([a, b]),
      milestoneId: null,
    });
    expect((await taskOf(b)).milestoneId).toBeNull();

    const dev = await employeeWith([], "Bulk Assignee");
    await onTeam(w.projectId, dev.user.id);
    expect(
      await bulkAssign(w.boss.actor, {
        tasks: await sel([a, b]),
        userId: dev.user.id,
      }),
    ).toEqual({ changed: 2, unchanged: 0 });
    expect(await currentAssignees(a)).toEqual([dev.user.id]);
    expect(
      await bulkAssign(w.boss.actor, {
        tasks: await sel([a, b]),
        userId: dev.user.id,
      }),
    ).toEqual({ changed: 0, unchanged: 2 });
    expect(
      (await auditWithAction("task.assigned")).every(
        (e) => (e.after as { bulk?: boolean }).bulk,
      ),
    ).toBe(true);
  });

  it("validates the request: 1..100 unique tasks", async () => {
    const [a] = await tasks(1);
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel([]),
          priority: "low",
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel([a, a]),
          priority: "low",
        }),
      ),
    ).toBe("VALIDATION");
    const many = Array.from(
      { length: BULK_TASK_LIMIT + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel(many),
          priority: "low",
        }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("all or nothing", () => {
  it("one blocked task rolls back the whole status change and names it", async () => {
    const [a, b] = await tasks(2);
    const pred = await insertTask(pool, w.projectId, w.boss.user.id);
    await addDependency(pool, pred, b);
    const err = await refusal(
      bulkChangeStatus(w.boss.actor, {
        tasks: await sel([a, b]),
        statusId: await statusId("Done"),
      }),
    );
    expect(err.code).toBe("CONFLICT");
    expect(err.details).toMatchObject({ taskId: b });
    expect((await taskOf(a)).statusCategory).toBe("open");
    expect(await auditOf("task", a)).toEqual([]);
  });

  it("never cascades: cancelling a task with open subtasks is refused", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    await insertTask(pool, w.projectId, w.boss.user.id, { parentId: parent });
    const [other] = await tasks(1);
    expect(
      await errorCode(
        bulkChangeStatus(w.boss.actor, {
          tasks: await sel([other, parent]),
          statusId: await statusId("Cancelled"),
        }),
      ),
    ).toBe("CONFLICT");
    expect((await taskOf(other)).statusCategory).toBe("open");
  });

  it("refuses new assignees on closed tasks, ineligible employees and milestones across projects", async () => {
    const [a, b] = await tasks(2);
    await completeTask(pool, b);
    const dev = await employeeWith([], "Closed Assignee");
    await onTeam(w.projectId, dev.user.id);
    expect(
      await errorCode(
        bulkAssign(w.boss.actor, {
          tasks: await sel([a, b]),
          userId: dev.user.id,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await currentAssignees(a)).toEqual([]);

    const outsider = await employeeWith([], "Off Team");
    expect(
      await errorCode(
        bulkAssign(w.boss.actor, {
          tasks: await sel([a]),
          userId: outsider.user.id,
        }),
      ),
    ).toBe("CONFLICT");

    const other = await makeProject(w.boss.actor);
    const [x] = await tasks(1, other.projectId);
    const m = await insertMilestone(pool, w.projectId);
    expect(
      (
        await refusal(
          bulkChangeMilestone(w.boss.actor, {
            tasks: await sel([a, x]),
            milestoneId: m,
          }),
        )
      ).message,
    ).toBe(BULK_ONE_PROJECT_MESSAGE);
    expect(
      await errorCode(
        bulkChangeMilestone(w.boss.actor, {
          tasks: await sel([x]),
          milestoneId: m,
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("refuses tasks of read-only projects", async () => {
    const [a] = await tasks(1);
    const other = await makeProject(w.boss.actor);
    const [x] = await tasks(1, other.projectId);
    await completeTask(pool, x);
    await completeProject(pool, other.projectId);
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel([a, x]),
          priority: "high",
        }),
      ),
    ).toBe("CONFLICT");
    expect((await taskOf(a)).priority).toBe("medium");
  });
});

describe("scope and permissions", () => {
  it("a hidden or missing task fails the whole request as not found", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Mixed Scope Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const [mine] = await tasks(1, w.projectId, dev.user.id);
    const [hidden] = await tasks(1);
    expect(
      await errorCode(
        bulkChangePriority(dev.actor, {
          tasks: await sel([mine, hidden]),
          priority: "high",
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        bulkChangePriority(dev.actor, {
          tasks: await sel([mine, "00000000-0000-4000-8000-000000000009"]),
          priority: "high",
        }),
      ),
    ).toBe("NOT_FOUND");
    expect((await taskOf(mine)).priority).toBe("medium");
    expect(
      await errorCode(
        bulkChangePriority(dev.actor, {
          tasks: await sel([mine]),
          priority: "high",
        }),
      ),
    ).toBe("OK");
  });

  it("partial permissions: cancelling needs tasks.cancel for every task", async () => {
    const noCancel = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL.filter(([k]) => k !== "tasks.cancel")],
      "Bulk No Cancel",
    );
    const [a, b] = await tasks(2);
    expect(
      await errorCode(
        bulkChangeStatus(noCancel.actor, {
          tasks: await sel([a, b]),
          statusId: await statusId("Cancelled"),
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        bulkChangeStatus(noCancel.actor, {
          tasks: await sel([a, b]),
          statusId: await statusId("In Progress"),
        }),
      ),
    ).toBe("OK");
    const noUpdate = await employeeWith(
      [...PROJECT_ACTIONS, ...TASKS_ALL.filter(([k]) => k !== "tasks.update")],
      "Bulk No Update",
    );
    expect(
      await errorCode(
        bulkChangePriority(noUpdate.actor, {
          tasks: await sel([a]),
          priority: "low",
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("versions", () => {
  it("refuses the request without a valid version for every task", async () => {
    const [a] = await tasks(1);
    for (const bad of [
      { taskId: a },
      { taskId: a, expectedVersion: 0 },
      { taskId: a, expectedVersion: "1" },
    ]) {
      expect(
        await errorCode(
          bulkChangePriority(w.boss.actor, { tasks: [bad], priority: "low" }),
        ),
      ).toBe("VALIDATION");
    }
    // The former shape (ids only) is no longer accepted.
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, { taskIds: [a], priority: "low" }),
      ),
    ).toBe("VALIDATION");
  });

  it("one stale task refuses every operation, naming it, and writes nothing", async () => {
    const [a, b] = await tasks(2);
    const dev = await employeeWith([], "Stale Assignee");
    await onTeam(w.projectId, dev.user.id);
    const m = await insertMilestone(pool, w.projectId);
    const selected = await sel([a, b]);
    await touch(b); // someone else edits b after the selection
    const codeOfB = (await taskOf(b)).code;
    const before = { a: await taskOf(a), b: await taskOf(b) };

    const inProgress = await statusId("In Progress");
    // Deferred calls: each operation starts only when its refusal handler
    // is attached, one after the other (this test is not about concurrency).
    for (const run of [
      () =>
        bulkChangeStatus(w.boss.actor, {
          tasks: selected,
          statusId: inProgress,
        }),
      () =>
        bulkChangePriority(w.boss.actor, {
          tasks: selected,
          priority: "urgent",
        }),
      () => bulkAssign(w.boss.actor, { tasks: selected, userId: dev.user.id }),
      () =>
        bulkChangeMilestone(w.boss.actor, { tasks: selected, milestoneId: m }),
    ]) {
      const err = await refusal(run());
      expect(err).toMatchObject({
        code: "CONFLICT",
        message: BULK_STALE_MESSAGE,
      });
      expect(err.details).toEqual({ staleTaskCodes: [codeOfB], refresh: true });
    }
    // No partial writes: the valid task and the stale one are untouched.
    expect(await taskOf(a)).toEqual(before.a);
    expect(await taskOf(b)).toEqual(before.b);
    expect(await currentAssignees(a)).toEqual([]);
    expect(await auditOf("task", a)).toEqual([]);

    // With the current versions the same request succeeds.
    expect(
      await bulkChangePriority(w.boss.actor, {
        tasks: await sel([a, b]),
        priority: "urgent",
      }),
    ).toEqual({
      changed: 2,
      unchanged: 0,
    });
  });

  it("an older version is stale even when the change was its own earlier bulk change", async () => {
    const [a, b] = await tasks(2);
    const selected = await sel([a, b]);
    await bulkChangePriority(w.boss.actor, {
      tasks: selected,
      priority: "high",
    });
    const err = await refusal(
      bulkChangePriority(w.boss.actor, { tasks: selected, priority: "low" }),
    );
    expect(err.message).toBe(BULK_STALE_MESSAGE);
    for (const id of [a, b]) expect((await taskOf(id)).priority).toBe("high");
  });

  it("a stale task the actor cannot see is not found, never reported as stale", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Stale Scope Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const [mine] = await tasks(1, w.projectId, dev.user.id);
    const [hidden] = await tasks(1);
    const selected = await sel([mine, hidden]);
    await touch(hidden);
    const err = await refusal(
      bulkChangePriority(dev.actor, { tasks: selected, priority: "high" }),
    );
    expect(err.code).toBe("NOT_FOUND");
    expect(JSON.stringify(err)).not.toContain(hidden);
    expect(JSON.stringify(err)).not.toContain((await taskOf(hidden)).code);
  });

  it("a concurrent edit committed while the bulk change waits for its lock makes it stale", async () => {
    const [a, b] = await tasks(2);
    const selected = await sel([a, b]);
    const holder = await openConnection();
    await holder.client.query("BEGIN");
    await holder.client.query(
      "update task set name = name || ' (concurrent)', version = version + 1, updated_by = owner_user_id where id = $1",
      [b],
    );
    const pending = refusal(
      bulkChangePriority(w.boss.actor, { tasks: selected, priority: "urgent" }),
    );
    await backendBlockedBy(holder.pid);
    await holder.client.query("COMMIT");
    const err = await pending;
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: BULK_STALE_MESSAGE,
    });
    expect((await taskOf(a)).priority).toBe("medium");
    expect(await auditOf("task", a)).toEqual([]);
  });
});

describe("concurrency", () => {
  it("overlapping bulk changes from the same selection: one wins, no deadlock, no partial write", async () => {
    const ids = await tasks(10);
    const reversed = [...ids].reverse();
    // Every request carries the versions read before any of them ran.
    const [s1, s2, s3] = [
      await sel(ids),
      await sel(reversed),
      await sel(ids.slice(3)),
    ];
    const inProgress = await statusId("In Progress");
    const results = await Promise.all([
      errorCode(
        bulkChangePriority(w.boss.actor, { tasks: s1, priority: "high" }),
      ),
      errorCode(
        bulkChangePriority(w.boss.actor, { tasks: s2, priority: "low" }),
      ),
      errorCode(
        bulkChangeStatus(w.boss.actor, { tasks: s3, statusId: inProgress }),
      ),
    ]);
    // Every pair overlaps: the first to lock wins, the others see a changed
    // version and refuse (never a deadlock, which would be another code).
    expect([...results].sort()).toEqual(["CONFLICT", "CONFLICT", "OK"]);
    const winner = results.indexOf("OK");
    const changedIds = winner === 2 ? ids.slice(3) : ids;
    const initial = new Map(s1.map((x) => [x.taskId, x.expectedVersion]));
    for (const id of ids) {
      const t = await taskOf(id);
      expect(t.version).toBe(
        (initial.get(id) ?? 0) + (changedIds.includes(id) ? 1 : 0),
      );
    }
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from audit_log where action in ('task.updated', 'task.status_changed') and entity_id = any($1::text[])",
      [ids],
    );
    expect(rows[0].n).toBe(changedIds.length);
  });

  it("overlapping bulk changes with fresh versions run one after the other", async () => {
    const ids = await tasks(6);
    const reversed = [...ids].reverse();
    // Sequential reads of the current versions: both succeed in turn.
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel(ids),
          priority: "high",
        }),
      ),
    ).toBe("OK");
    expect(
      await errorCode(
        bulkChangePriority(w.boss.actor, {
          tasks: await sel(reversed),
          priority: "low",
        }),
      ),
    ).toBe("OK");
    for (const id of ids) expect((await taskOf(id)).priority).toBe("low");
  });
});

describe("lock order with single-task changes (review 2026-12-18)", () => {
  /**
   * Another transaction holds `held` FOR UPDATE (as a single-task change
   * does: completing, cancelling or moving that task). The bulk change must
   * wait for it while holding no task row, so the other transaction can
   * still lock `needed` (one of the bulk's selected tasks) without waiting.
   */
  async function waitsBeforeTaskRows(
    held: string,
    needed: string,
    mode: "share" | "update",
    bulk: () => Promise<unknown>,
  ) {
    const holder = await openConnection();
    await holder.client.query("BEGIN");
    await holder.client.query("SET LOCAL lock_timeout = '3s'");
    await holder.client.query("select id from task where id = $1 for update", [
      held,
    ]);
    const pending = errorCode(bulk());
    await backendBlockedBy(holder.pid);
    // Without the fix the bulk change would hold `needed` here: this would
    // wait (lock timeout 55P03, or a deadlock 40P01).
    await holder.client.query(`select id from task where id = $1 for ${mode}`, [
      needed,
    ]);
    await holder.client.query("COMMIT");
    expect(await pending).toBe("OK");
  }

  it("reopening a subtask while its parent is being completed (the parent waits on a selected predecessor)", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c1 = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    await completeTask(pool, c1);
    const x = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, x);
    await addDependency(pool, x, p); // completing p locks x FOR SHARE
    const toDo = await statusId("To Do");
    await waitsBeforeTaskRows(p, x, "share", async () =>
      bulkChangeStatus(w.boss.actor, {
        tasks: await sel([c1, x]),
        statusId: toDo,
      }),
    );
    for (const id of [c1, x])
      expect((await taskOf(id)).statusCategory).toBe("open");
  });

  it("reopening a subtask while its parent is being cancelled with its open subtasks", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c1 = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    await completeTask(pool, c1);
    const d = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    const toDo = await statusId("To Do");
    // The cascade locks the open sibling d FOR UPDATE.
    await waitsBeforeTaskRows(p, d, "update", async () =>
      bulkChangeStatus(w.boss.actor, {
        tasks: await sel([c1, d]),
        statusId: toDo,
      }),
    );
    expect((await taskOf(c1)).statusCategory).toBe("open");
  });

  it("reopening a subtask while its parent is being moved under a selected task", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c1 = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    await completeTask(pool, c1);
    const n = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, n);
    const toDo = await statusId("To Do");
    // Moving p under n locks n FOR SHARE.
    await waitsBeforeTaskRows(p, n, "share", async () =>
      bulkChangeStatus(w.boss.actor, {
        tasks: await sel([c1, n]),
        statusId: toDo,
      }),
    );
  });

  it("completing a task while its predecessor is being changed", async () => {
    const r = await insertTask(pool, w.projectId, w.boss.user.id);
    await completeTask(pool, r);
    const x = await insertTask(pool, w.projectId, w.boss.user.id);
    await addDependency(pool, r, x);
    const y = await insertTask(pool, w.projectId, w.boss.user.id);
    const done = await statusId("Done");
    await waitsBeforeTaskRows(r, y, "update", async () =>
      bulkChangeStatus(w.boss.actor, {
        tasks: await sel([x, y]),
        statusId: done,
      }),
    );
    for (const id of [x, y])
      expect((await taskOf(id)).statusCategory).toBe("completed");
  });

  it("bulk changes of one project run one after the other (advisory lock)", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c1 = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    await completeTask(pool, c1);
    const z = await insertTask(pool, w.projectId, w.boss.user.id);
    const toDo = await statusId("To Do");
    for (let round = 0; round < 5; round += 1) {
      // Both selections are read first, so the two requests start together.
      const [reopen, others] = [await sel([c1]), await sel([p, z])];
      const [a, b] = await Promise.all([
        errorCode(
          bulkChangeStatus(w.boss.actor, { tasks: reopen, statusId: toDo }),
        ),
        errorCode(
          bulkChangePriority(w.boss.actor, {
            tasks: others,
            priority: round % 2 ? "low" : "high",
          }),
        ),
      ]);
      expect([a, b]).toEqual(["OK", "OK"]);
      await completeTask(pool, c1);
    }
  });
});

describe("a selected parent and child while the child is reopened on its own", () => {
  const RETRY = "Another change happened at the same time. Please try again.";

  async function settle(p: Promise<unknown>) {
    try {
      await p;
      return null;
    } catch (e) {
      return e as { code: string; message: string };
    }
  }

  it("both start at the parent: the bulk change waits holding no task row, then sees the reopening", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    await completeTask(pool, c);
    const selected = await sel([p, c]);
    const inProgress = await statusId("In Progress");

    // The single reopening's lock order: parent FOR SHARE, then the task.
    const single = await openConnection();
    await single.client.query("BEGIN");
    await single.client.query("SET LOCAL lock_timeout = '3s'");
    await single.client.query("select id from task where id = $1 for share", [
      p,
    ]);
    const pending = settle(
      bulkChangeStatus(w.boss.actor, { tasks: selected, statusId: inProgress }),
    );
    await backendBlockedBy(single.pid);
    // Whatever the id order, the bulk change holds neither task yet.
    await single.client.query("select id from task where id = $1 for update", [
      c,
    ]);
    await setTaskStatus(single.client, c, "To Do");
    await single.client.query("COMMIT");

    const err = await pending;
    expect(err).toMatchObject({
      code: "CONFLICT",
      message: BULK_STALE_MESSAGE,
    });
    expect((await taskOf(c)).statusCategory).toBe("open"); // the reopening
    expect((await taskOf(p)).statusId).not.toBe(inProgress); // nothing from the bulk
    expect(await auditOf("task", p)).toEqual([]);
  });

  it("the real services, run together, never deadlock", async () => {
    const p = await insertTask(pool, w.projectId, w.boss.user.id);
    const c = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: p,
    });
    const [toDo, blocked] = [
      await statusId("To Do"),
      await statusId("Blocked"),
    ];
    for (let round = 0; round < 8; round += 1) {
      await completeTask(pool, c);
      const selected = await sel([p, c]);
      const child = await taskOf(c);
      const [bulk, single] = await Promise.all([
        settle(
          bulkChangeStatus(w.boss.actor, {
            tasks: selected,
            statusId: round % 2 ? toDo : blocked,
          }),
        ),
        settle(
          changeTaskStatus(w.boss.actor, {
            taskId: c,
            expectedVersion: child.version,
            statusId: toDo,
          }),
        ),
      ]);
      // One may lose to the other (a stale version), never to a deadlock.
      for (const r of [bulk, single]) {
        if (r) {
          expect(r.code).toBe("CONFLICT");
          expect(r.message).not.toBe(RETRY);
        }
      }
      expect((await taskOf(c)).statusCategory).not.toBe("completed");
    }
  });
});

describe("the remaining cycle (a selected task moved under another selected task)", () => {
  it("is rolled back whole and reported as a retryable conflict", async () => {
    const [x, y] = await tasks(2);
    const [lo, hi] = [x, y].sort();
    const selected = await sel([lo, hi]);
    const before = { lo: await taskOf(lo), hi: await taskOf(hi) };

    // A single move of `hi` under `lo` locks hi FOR UPDATE, then lo FOR
    // SHARE. The bulk change locks lo, then waits for hi: a real cycle.
    const mover = await openConnection();
    await mover.client.query("BEGIN");
    // This side checks for deadlocks late, so PostgreSQL picks the bulk
    // change as the victim (test database: superuser setting).
    await mover.client.query("SET LOCAL deadlock_timeout = '10s'");
    await mover.client.query("select id from task where id = $1 for update", [
      hi,
    ]);
    const pending = bulkChangePriority(w.boss.actor, {
      tasks: selected,
      priority: "urgent",
    }).then(
      () => null,
      (e: { code: string; message: string; details?: unknown }) => e,
    );
    await backendBlockedBy(mover.pid);
    // Handled at once; an unexpected failure is rethrown below, not lost.
    const moving = mover.client
      .query("select id from task where id = $1 for share", [lo])
      .then(
        () => null,
        (e: unknown) => e,
      );
    const err = await pending;
    const moverError = await moving;
    await mover.client.query("ROLLBACK");
    if (moverError) throw moverError;

    expect(err).toMatchObject({
      code: "CONFLICT",
      message: "Another change happened at the same time. Please try again.",
    });
    expect(JSON.stringify(err)).not.toMatch(/40P01|deadlock/i);
    // Nothing written: rows and audit unchanged.
    expect(await taskOf(lo)).toEqual(before.lo);
    expect(await taskOf(hi)).toEqual(before.hi);
    expect(await auditOf("task", lo)).toEqual([]);
    expect(await auditOf("task", hi)).toEqual([]);
    // Retryable: the same request succeeds afterwards.
    expect(
      await bulkChangePriority(w.boss.actor, {
        tasks: selected,
        priority: "urgent",
      }),
    ).toMatchObject({
      changed: 2,
    });
  });
});
