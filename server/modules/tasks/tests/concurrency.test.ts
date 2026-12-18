// Races between the planned transactions (migration 0009), at the database
// level. Deterministic: the first transaction runs and stays open, the
// second must be seen waiting on a lock (waitUntilBlocked, never a sleep),
// then the first commits. Every case checks the winner, that no side
// deadlocked (40P01) and that the final ownership state is valid.
// Synthetic data only.
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { TASK_DB_MESSAGES as M } from "../constants";
import {
  addDependency,
  assignTask,
  changeProjectOwnerSql,
  completeProject,
  completeTask,
  currentAssignments,
  deactivateSql,
  employeeStatus,
  expectDbError,
  expectNoDeadlock,
  insertProject,
  insertTask,
  joinTeam,
  makeWorld,
  moveTask,
  ownershipViolations,
  person,
  projectOwner,
  race,
  removeFromTeamSql,
  reopenTask,
  taskRow,
} from "./helpers";

let boss: string;
let clientId: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  ({ boss, clientId } = await makeWorld());
});

afterEach(async () => {
  await releaseConnections();
});

async function expectValidOwnership() {
  expect(await ownershipViolations()).toEqual([]);
}

describe("deactivating a project owner vs changing that project's owner", () => {
  let owner: string;
  let replacement: string;
  let next: string;
  let projectId: string;
  let task: string;

  beforeEach(async () => {
    owner = await person("Owner E");
    replacement = await person("Replacement R");
    next = await person("Next Owner F");
    projectId = await insertProject(pool, clientId, owner);
    task = await insertTask(pool, projectId, owner);
  });

  it("deactivation first: both succeed and the new owner ends up with the project and its open tasks", async () => {
    const r = await race(
      (c) => deactivateSql(c, owner, replacement, boss),
      (c) => changeProjectOwnerSql(c, projectId, next, boss),
    );
    expectNoDeadlock(r);
    expect(r).toEqual({ first: null, second: null });
    expect(await projectOwner(projectId)).toBe(next);
    expect((await taskRow(task)).owner_user_id).toBe(next);
    expect(await employeeStatus(owner)).toBe("inactive");
    await expectValidOwnership();
  });

  it("owner change first: both succeed and the deactivation finds nothing left to pass on", async () => {
    const r = await race(
      (c) => changeProjectOwnerSql(c, projectId, next, boss),
      (c) => deactivateSql(c, owner, replacement, boss),
    );
    expectNoDeadlock(r);
    expect(r).toEqual({ first: null, second: null });
    expect(await projectOwner(projectId)).toBe(next);
    expect((await taskRow(task)).owner_user_id).toBe(next);
    expect(await employeeStatus(owner)).toBe("inactive");
    await expectValidOwnership();
  });
});

describe("deactivating an employee vs making them the owner of another project", () => {
  let employee: string;
  let projectId: string;

  beforeEach(async () => {
    employee = await person("Employee E");
    projectId = await insertProject(pool, clientId, boss);
  });

  it("deactivation first: the owner change is refused", async () => {
    const r = await race(
      (c) => deactivateSql(c, employee, null, boss),
      (c) => changeProjectOwnerSql(c, projectId, employee, boss),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.projectOwnerActive);
    expect(await projectOwner(projectId)).toBe(boss);
    expect(await employeeStatus(employee)).toBe("inactive");
    await expectValidOwnership();
  });

  it("owner change first: the deactivation is refused", async () => {
    const r = await race(
      (c) => changeProjectOwnerSql(c, projectId, employee, boss),
      (c) => deactivateSql(c, employee, null, boss),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.employeeOwnsProjects);
    expect(await projectOwner(projectId)).toBe(employee);
    expect(await employeeStatus(employee)).toBe("active");
    await expectValidOwnership();
  });
});

describe("deactivating a project owner with replacement R vs deactivating R", () => {
  let owner: string;
  let replacement: string;
  let projectId: string;

  beforeEach(async () => {
    owner = await person("Owner E");
    replacement = await person("Replacement R");
    projectId = await insertProject(pool, clientId, owner);
    await insertTask(pool, projectId, owner);
  });

  it("E first: R, now a project owner, cannot be deactivated", async () => {
    const r = await race(
      (c) => deactivateSql(c, owner, replacement, boss),
      (c) => deactivateSql(c, replacement, null, boss),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.employeeOwnsProjects);
    expect(await projectOwner(projectId)).toBe(replacement);
    expect(await employeeStatus(replacement)).toBe("active");
    await expectValidOwnership();
  });

  it("R first: E's projects cannot pass to the inactive R", async () => {
    const r = await race(
      (c) => deactivateSql(c, replacement, null, boss),
      (c) => deactivateSql(c, owner, replacement, boss),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.projectOwnerActive);
    expect(await projectOwner(projectId)).toBe(owner);
    expect(await employeeStatus(owner)).toBe("active");
    expect(await employeeStatus(replacement)).toBe("inactive");
    await expectValidOwnership();
  });
});

describe("deactivating a team member vs giving them work", () => {
  let employee: string;
  let projectId: string;

  beforeEach(async () => {
    employee = await person("Employee E");
    projectId = await insertProject(pool, clientId, boss);
    await joinTeam(pool, projectId, employee);
  });

  const deactivate = (c: PoolClient) => deactivateSql(c, employee, null, boss);

  describe("assigning them to a task", () => {
    let task: string;
    beforeEach(async () => {
      task = await insertTask(pool, projectId, boss);
    });

    it("deactivation first: the assignment is refused", async () => {
      const r = await race(deactivate, (c) => assignTask(c, task, employee));
      expectNoDeadlock(r);
      expect(r.first).toBeNull();
      expectDbError(r.second, "23514", M.assigneeNotEligible);
      expect(await currentAssignments(employee)).toBe(0);
      await expectValidOwnership();
    });

    it("assignment first: both succeed and the deactivation ends it", async () => {
      const r = await race((c) => assignTask(c, task, employee), deactivate);
      expectNoDeadlock(r);
      expect(r).toEqual({ first: null, second: null });
      expect(await currentAssignments(employee)).toBe(0);
      expect(await employeeStatus(employee)).toBe("inactive");
      await expectValidOwnership();
    });
  });

  describe("creating a task they own", () => {
    it("deactivation first: the task is refused", async () => {
      const r = await race(deactivate, (c) =>
        insertTask(c, projectId, employee),
      );
      expectNoDeadlock(r);
      expect(r.first).toBeNull();
      expectDbError(r.second, "23514", M.ownerNotEligible);
      await expectValidOwnership();
    });

    it("task first: both succeed and the task passes to the project owner", async () => {
      let created = "";
      const r = await race(async (c) => {
        created = await insertTask(c, projectId, employee);
      }, deactivate);
      expectNoDeadlock(r);
      expect(r).toEqual({ first: null, second: null });
      expect((await taskRow(created)).owner_user_id).toBe(boss);
      await expectValidOwnership();
    });
  });

  describe("reopening a task they own", () => {
    let task: string;
    beforeEach(async () => {
      task = await insertTask(pool, projectId, employee);
      await completeTask(pool, task);
    });

    it("deactivation first: the reopening is refused", async () => {
      const r = await race(deactivate, (c) => reopenTask(c, task));
      expectNoDeadlock(r);
      expect(r.first).toBeNull();
      expectDbError(r.second, "23514", M.ownerNotEligible);
      expect((await taskRow(task)).status_category).toBe("completed");
      await expectValidOwnership();
    });

    it("reopening first: both succeed and the task passes to the project owner", async () => {
      const r = await race((c) => reopenTask(c, task), deactivate);
      expectNoDeadlock(r);
      expect(r).toEqual({ first: null, second: null });
      expect(await taskRow(task)).toMatchObject({
        status_category: "open",
        owner_user_id: boss,
      });
      await expectValidOwnership();
    });
  });

  describe("removing them from the team", () => {
    let owned: string;
    beforeEach(async () => {
      owned = await insertTask(pool, projectId, employee);
      await assignTask(pool, await insertTask(pool, projectId, boss), employee);
    });

    async function expectFinal() {
      expect((await taskRow(owned)).owner_user_id).toBe(boss);
      expect(await currentAssignments(employee)).toBe(0);
      expect(await employeeStatus(employee)).toBe("inactive");
      const { rows } = await pool.query<{ n: number }>(
        "select count(*)::int as n from project_assignment where user_id = $1 and removed_at is null",
        [employee],
      );
      expect(rows[0].n).toBe(0);
      await expectValidOwnership();
    }

    it("deactivation first: both succeed", async () => {
      const r = await race(deactivate, (c) =>
        removeFromTeamSql(c, projectId, employee, boss),
      );
      expectNoDeadlock(r);
      expect(r).toEqual({ first: null, second: null });
      await expectFinal();
    });

    it("team removal first: both succeed", async () => {
      const r = await race(
        (c) => removeFromTeamSql(c, projectId, employee, boss),
        deactivate,
      );
      expectNoDeadlock(r);
      expect(r).toEqual({ first: null, second: null });
      await expectFinal();
    });
  });
});

describe("task trees and dependencies", () => {
  let projectId: string;
  beforeEach(async () => {
    projectId = await insertProject(pool, clientId, boss);
  });

  it("two moves that together would make a cycle: the second is refused", async () => {
    const a = await insertTask(pool, projectId, boss);
    const b = await insertTask(pool, projectId, boss);
    const r = await race(
      (c) => moveTask(c, a, b),
      (c) => moveTask(c, b, a),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.treeCycle);
    expect((await taskRow(a)).parent_task_id).toBe(b);
    expect((await taskRow(b)).parent_task_id).toBeNull();
  });

  it("two dependencies that together would make a cycle: the second is refused", async () => {
    const a = await insertTask(pool, projectId, boss);
    const b = await insertTask(pool, projectId, boss);
    const r = await race(
      (c) => addDependency(c, a, b),
      (c) => addDependency(c, b, a),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.dependencyCycle);
  });

  it("a subtask added while its parent is completed: the completion is refused", async () => {
    const parent = await insertTask(pool, projectId, boss);
    const r = await race(
      (c) => insertTask(c, projectId, boss, { parentId: parent }),
      (c) => completeTask(c, parent),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
  });

  it("a parent completed while a subtask is added: the subtask is refused", async () => {
    const parent = await insertTask(pool, projectId, boss);
    const r = await race(
      (c) => completeTask(c, parent),
      (c) => insertTask(c, projectId, boss, { parentId: parent }),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.parentClosed);
  });

  it("a predecessor reopened while its successor is completed: the completion is refused", async () => {
    const pred = await insertTask(pool, projectId, boss);
    const succ = await insertTask(pool, projectId, boss);
    await addDependency(pool, pred, succ);
    await completeTask(pool, pred);
    const r = await race(
      (c) => reopenTask(c, pred),
      (c) => completeTask(c, succ),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openPredecessors);
  });

  it("a predecessor added while the successor is completed: the completion is refused", async () => {
    const pred = await insertTask(pool, projectId, boss);
    const succ = await insertTask(pool, projectId, boss);
    const r = await race(
      (c) => addDependency(c, pred, succ),
      (c) => completeTask(c, succ),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openPredecessors);
  });
});

describe("project completion vs new tasks", () => {
  let projectId: string;
  beforeEach(async () => {
    projectId = await insertProject(pool, clientId, boss);
  });

  it("task first: the completion is refused", async () => {
    const r = await race(
      (c) => insertTask(c, projectId, boss),
      (c) => completeProject(c, projectId),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.projectCompleteOpenTasks);
  });

  it("completion first: the task is refused", async () => {
    const r = await race(
      (c) => completeProject(c, projectId),
      (c) => insertTask(c, projectId, boss),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "42501", M.closedProject);
  });
});
