// Finish-to-start dependencies (T9, D7): add and remove, blocked-by and
// blocking views, the picker (visible tasks of the same project only), no
// self, cycle, ancestor/descendant or cross-project pairs, at most 50
// predecessors, removal audit, completion blocked by an open predecessor,
// scope, read-only projects and concurrent additions. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { MAX_TASK_DEPENDENCIES } from "@/server/modules/tasks/constants";
import {
  CROSS_PROJECT_MESSAGE,
  CYCLE_MESSAGE,
  DUPLICATE_DEPENDENCY_MESSAGE,
  LIMIT_MESSAGE,
  SELF_DEPENDENCY_MESSAGE,
  TREE_DEPENDENCY_MESSAGE,
  addDependency,
  dependencyOptions,
  removeDependency,
  taskDependencies,
} from "@/server/modules/tasks/dependency-service";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { PROJECT_ACTIONS } from "../../projects/tests/helpers";
import {
  addDependency as addDependencySql,
  archiveProject,
  completeProject,
  completeTask,
  insertTask,
} from "./helpers";
import {
  TASKS_ALL,
  auditOf,
  blob,
  employeeWith,
  makeProject,
  onTeam,
  serviceWorld,
  tasksAt,
} from "./service-helpers";

let w: Awaited<ReturnType<typeof serviceWorld>>;

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; message: string };
    return { code: err.code, message: err.message };
  }
  throw new Error("Expected a refusal");
}

async function dependencyCount(successorId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "select count(*)::int as n from task_dependency where successor_task_id = $1",
    [successorId],
  );
  return rows[0].n;
}

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await serviceWorld();
});

afterEach(async () => {
  await releaseConnections();
});

describe("adding and removing", () => {
  it("adds, shows blocked-by and blocking, removes with audit", async () => {
    const a = await insertTask(pool, w.projectId, w.boss.user.id);
    const b = await insertTask(pool, w.projectId, w.boss.user.id);
    const { dependencyId } = await addDependency(w.boss.actor, {
      taskId: b,
      predecessorTaskId: a,
    });

    const ofB = await taskDependencies(w.boss.actor, b);
    expect(ofB.blockedBy.map((d) => d.id)).toEqual([a]);
    expect(ofB.completionBlocked).toBe(true);
    expect(ofB.canManage).toBe(true);
    const ofA = await taskDependencies(w.boss.actor, a);
    expect(ofA.blocking.map((d) => d.id)).toEqual([b]);

    await removeDependency(w.boss.actor, { taskId: b, dependencyId });
    expect(await dependencyCount(b)).toBe(0);
    const audit = await auditOf("task", b);
    expect(audit.map((e) => e.action)).toEqual([
      "task.dependency_added",
      "task.dependency_removed",
    ]);
    expect(audit[1].before).toEqual({ dependencyId, predecessorTaskId: a });
    expect(
      await errorCode(
        removeDependency(w.boss.actor, { taskId: b, dependencyId }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("refuses self, duplicate, ancestor/descendant and cycles", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const x = await insertTask(pool, w.projectId, w.boss.user.id);
    const y = await insertTask(pool, w.projectId, w.boss.user.id);
    const z = await insertTask(pool, w.projectId, w.boss.user.id);

    expect(
      (
        await refusal(
          addDependency(w.boss.actor, { taskId: x, predecessorTaskId: x }),
        )
      ).message,
    ).toBe(SELF_DEPENDENCY_MESSAGE);
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, {
            taskId: child,
            predecessorTaskId: parent,
          }),
        )
      ).message,
    ).toBe(TREE_DEPENDENCY_MESSAGE);
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, {
            taskId: parent,
            predecessorTaskId: child,
          }),
        )
      ).message,
    ).toBe(TREE_DEPENDENCY_MESSAGE);
    await addDependency(w.boss.actor, { taskId: y, predecessorTaskId: x });
    await addDependency(w.boss.actor, { taskId: z, predecessorTaskId: y });
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, { taskId: y, predecessorTaskId: x }),
        )
      ).message,
    ).toBe(DUPLICATE_DEPENDENCY_MESSAGE);
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, { taskId: x, predecessorTaskId: z }),
        )
      ).message,
    ).toBe(CYCLE_MESSAGE);
  });

  it("refuses tasks of another project as cross-project, and hidden ones as not found", async () => {
    const a = await insertTask(pool, w.projectId, w.boss.user.id);
    const other = await makeProject(w.boss.actor);
    const foreign = await insertTask(pool, other.projectId, w.boss.user.id);
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, {
            taskId: a,
            predecessorTaskId: foreign,
          }),
        )
      ).message,
    ).toBe(CROSS_PROJECT_MESSAGE);

    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Own Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const mine = await insertTask(pool, w.projectId, dev.user.id);
    expect(
      await errorCode(
        addDependency(dev.actor, { taskId: mine, predecessorTaskId: a }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        addDependency(dev.actor, { taskId: a, predecessorTaskId: mine }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("allows at most 50 predecessors", async () => {
    const succ = await insertTask(pool, w.projectId, w.boss.user.id);
    for (let i = 0; i < MAX_TASK_DEPENDENCIES; i += 1) {
      const p = await insertTask(pool, w.projectId, w.boss.user.id);
      await addDependencySql(pool, p, succ);
    }
    const extra = await insertTask(pool, w.projectId, w.boss.user.id);
    expect(
      (
        await refusal(
          addDependency(w.boss.actor, {
            taskId: succ,
            predecessorTaskId: extra,
          }),
        )
      ).message,
    ).toBe(LIMIT_MESSAGE);
    expect(await dependencyCount(succ)).toBe(MAX_TASK_DEPENDENCIES);
  });

  it("is refused in completed and archived projects, and without the permission", async () => {
    const a = await insertTask(pool, w.projectId, w.boss.user.id);
    const b = await insertTask(pool, w.projectId, w.boss.user.id);
    const viewer = await employeeWith(
      [
        ...PROJECT_ACTIONS,
        ...TASKS_ALL.filter(([k]) => k !== "tasks.manage_dependencies"),
      ],
      "No Deps",
    );
    expect(
      await errorCode(
        addDependency(viewer.actor, { taskId: b, predecessorTaskId: a }),
      ),
    ).toBe("FORBIDDEN");
    await completeTask(pool, a);
    await completeTask(pool, b);
    await completeProject(pool, w.projectId);
    expect(
      await errorCode(
        addDependency(w.boss.actor, { taskId: b, predecessorTaskId: a }),
      ),
    ).toBe("CONFLICT");
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(
        addDependency(w.boss.actor, { taskId: b, predecessorTaskId: a }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("visibility", () => {
  it("the picker offers only visible tasks of the same project that keep the graph valid", async () => {
    const parent = await insertTask(pool, w.projectId, w.boss.user.id, {
      name: "Picker Parent",
    });
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
      name: "Picker Child",
    });
    const free = await insertTask(pool, w.projectId, w.boss.user.id, {
      name: "Picker Free",
    });
    const succ = await insertTask(pool, w.projectId, w.boss.user.id, {
      name: "Picker Successor",
    });
    await addDependencySql(pool, child, succ);
    const other = await makeProject(w.boss.actor);
    await insertTask(pool, other.projectId, w.boss.user.id, {
      name: "Picker Elsewhere",
    });

    const options = (
      await dependencyOptions(w.boss.actor, { taskId: child })
    ).map((o) => o.value);
    // Not itself, its parent, or its own successor (a cycle); nothing from other projects.
    expect(options).toEqual([free]);
  });

  it("names only visible tasks; hidden ones are flagged without counts", async () => {
    const dev = await employeeWith(
      [...PROJECT_ACTIONS, ...tasksAt("own")],
      "Narrow Dev",
    );
    await onTeam(w.projectId, dev.user.id);
    const mine = await insertTask(pool, w.projectId, dev.user.id);
    const hidden = await insertTask(pool, w.projectId, w.boss.user.id, {
      name: "Secret Predecessor",
    });
    await addDependencySql(pool, hidden, mine);
    const view = await taskDependencies(dev.actor, mine);
    expect(view.blockedBy).toEqual([]);
    expect(view.hiddenBlockedBy).toBe(true);
    expect(view.completionBlocked).toBe(true);
    expect(blob(view)).not.toContain("Secret Predecessor");
    expect(blob(view)).not.toContain(hidden);
    expect(await errorCode(taskDependencies(dev.actor, hidden))).toBe(
      "NOT_FOUND",
    );
  });
});

describe("concurrency", () => {
  it("two opposite additions never create a cycle", async () => {
    const a = await insertTask(pool, w.projectId, w.boss.user.id);
    const b = await insertTask(pool, w.projectId, w.boss.user.id);
    const results = await Promise.all([
      errorCode(
        addDependency(w.boss.actor, { taskId: b, predecessorTaskId: a }),
      ),
      errorCode(
        addDependency(w.boss.actor, { taskId: a, predecessorTaskId: b }),
      ),
    ]);
    expect(results.filter((r) => r === "OK")).toHaveLength(1);
    expect(results.filter((r) => r === "CONFLICT")).toHaveLength(1);
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from task_dependency where project_id = $1",
      [w.projectId],
    );
    expect(rows[0].n).toBe(1);
  });

  it("concurrent additions never exceed 50 predecessors", async () => {
    const succ = await insertTask(pool, w.projectId, w.boss.user.id);
    for (let i = 0; i < MAX_TASK_DEPENDENCIES - 1; i += 1) {
      await addDependencySql(
        pool,
        await insertTask(pool, w.projectId, w.boss.user.id),
        succ,
      );
    }
    const p1 = await insertTask(pool, w.projectId, w.boss.user.id);
    const p2 = await insertTask(pool, w.projectId, w.boss.user.id);
    const results = await Promise.all([
      errorCode(
        addDependency(w.boss.actor, { taskId: succ, predecessorTaskId: p1 }),
      ),
      errorCode(
        addDependency(w.boss.actor, { taskId: succ, predecessorTaskId: p2 }),
      ),
    ]);
    expect(results.sort()).toEqual(["CONFLICT", "OK"]);
    expect(await dependencyCount(succ)).toBe(MAX_TASK_DEPENDENCIES);
  });
});
