// Database rules of migration 0009 for tasks, milestones, dependencies,
// status history and task statuses (direct SQL, the last line of defence).
// Ownership and deactivation rules are in ownership-db.test.ts; races are in
// concurrency.test.ts. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { pgErrorOf, releaseConnections } from "@/test/locks";
import {
  DEFAULT_TASK_STATUSES,
  MAX_TASK_DEPENDENCIES,
  MAX_TASK_DEPTH,
  TASK_DB_MESSAGES as M,
} from "../constants";
import {
  addDependency,
  archiveProject,
  assignTask,
  cancelProject,
  cancelTask,
  completeProject,
  completeTask,
  expectDbError,
  insertMilestone,
  insertProject,
  insertTask,
  makeWorld,
  moveTask,
  person,
  reopenTask,
  setMilestoneStatus,
  setTaskStatus,
  tx,
} from "./helpers";

const MIGRATION = readFileSync(
  join(process.cwd(), "db/migrations/0009_task_milestone_management.sql"),
  "utf8",
);

let boss: string;
let clientId: string;
let projectId: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  ({ boss, clientId } = await makeWorld());
  projectId = await insertProject(pool, clientId, boss);
});

afterEach(async () => {
  await releaseConnections();
});

const q = (sql: string, params: unknown[] = []) =>
  pgErrorOf(pool.query(sql, params));

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(sql, params);
  return rows[0].n;
}

/** A chain of `n` tasks, each under the previous one; returns them top-down. */
async function chain(n: number, parentId: string | null = null) {
  const ids: string[] = [];
  let parent = parentId;
  for (let i = 0; i < n; i += 1) {
    parent = await insertTask(pool, projectId, boss, { parentId: parent });
    ids.push(parent);
  }
  return ids;
}

describe("task identity", () => {
  it("generates codes; tasks are never deleted and their code, project and identity never change", async () => {
    const a = await insertTask(pool, projectId, boss);
    const b = await insertTask(pool, projectId, boss);
    const { rows } = await pool.query<{ code: string }>(
      "select code from task where id = any($1) order by code",
      [[a, b]],
    );
    expect(rows.map((r) => r.code)).toEqual(["TSK-00001", "TSK-00002"]);

    const other = await insertProject(pool, clientId, boss);
    expectDbError(
      await q("delete from task where id = $1", [a]),
      "42501",
      M.taskDelete,
    );
    for (const [sql, params] of [
      ["update task set code = 'TSK-99999' where id = $1", [a]],
      ["update task set project_id = $2 where id = $1", [a, other]],
      [
        "update task set created_at = now() - interval '1 day' where id = $1",
        [a],
      ],
    ] as const) {
      expectDbError(await q(sql, [...params]), "42501", M.taskIdentity);
    }
    for (const table of [
      "task",
      "milestone",
      "task_assignment",
      "task_dependency",
      "task_status_change",
      "task_status",
    ]) {
      expect(await q(`truncate ${table} cascade`), table).not.toBeNull();
    }
    expect(await count("select count(*)::int as n from task")).toBe(2);
    expect(await count("select count(*)::int as n from task_status")).toBe(
      DEFAULT_TASK_STATUSES.length,
    );
  });

  it("parents, milestones, dependencies and assignments stay inside one project", async () => {
    const other = await insertProject(pool, clientId, boss);
    const foreignTask = await insertTask(pool, other, boss);
    const foreignMilestone = await insertMilestone(pool, other);
    const t = await insertTask(pool, projectId, boss);

    expectDbError(
      await pgErrorOf(
        insertTask(pool, projectId, boss, { parentId: foreignTask }),
      ),
      "23503",
    );
    expectDbError(
      await pgErrorOf(
        insertTask(pool, projectId, boss, { milestoneId: foreignMilestone }),
      ),
      "23503",
    );
    expectDbError(
      await pgErrorOf(addDependency(pool, t, foreignTask)),
      "23503",
    );
    expectDbError(
      await q(
        "insert into task_assignment (task_id, project_id, user_id) values ($1, $2, $3)",
        [t, other, boss],
      ),
      "23503",
    );
  });
});

describe("subtasks", () => {
  it(`nest at most ${MAX_TASK_DEPTH} levels, counting the height of a moved subtree`, async () => {
    const levels = await chain(MAX_TASK_DEPTH);
    expectDbError(
      await pgErrorOf(
        insertTask(pool, projectId, boss, {
          parentId: levels[MAX_TASK_DEPTH - 1],
        }),
      ),
      "23514",
      M.treeDepth,
    );

    // A subtree three levels high (height 2).
    const [top] = await chain(3);
    // Under level 8: 8 + 3 = 11 levels.
    expectDbError(
      await pgErrorOf(moveTask(pool, top, levels[7])),
      "23514",
      M.treeDepth,
    );
    // Under level 7: exactly 10 levels.
    await moveTask(pool, top, levels[6]);
    expect(
      await count(
        "select count(*)::int as n from task where parent_task_id = $1",
        [levels[6]],
      ),
    ).toBe(2);
  });

  it("a task cannot be moved under itself or one of its subtasks", async () => {
    const [a, , c] = await chain(3);
    expectDbError(await pgErrorOf(moveTask(pool, a, a)), "23514", M.treeCycle);
    expectDbError(await pgErrorOf(moveTask(pool, a, c)), "23514", M.treeCycle);
  });

  it("a task cannot be moved where it would depend on its own ancestor or subtask", async () => {
    const x = await insertTask(pool, projectId, boss);
    const y = await insertTask(pool, projectId, boss);
    const yChild = await insertTask(pool, projectId, boss, { parentId: y });
    await addDependency(pool, y, x);
    expectDbError(
      await pgErrorOf(moveTask(pool, x, y)),
      "23514",
      M.treeDependency,
    );
    expectDbError(
      await pgErrorOf(moveTask(pool, x, yChild)),
      "23514",
      M.treeDependency,
    );
    // The reverse direction: y's subtree moved under x.
    expectDbError(
      await pgErrorOf(moveTask(pool, y, x)),
      "23514",
      M.treeDependency,
    );
  });

  it("completed or cancelled tasks accept no new, moved or reopened subtasks", async () => {
    const parent = await insertTask(pool, projectId, boss);
    const child = await insertTask(pool, projectId, boss, { parentId: parent });
    const loose = await insertTask(pool, projectId, boss);
    await completeTask(pool, child);
    await completeTask(pool, parent);

    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, boss, { parentId: parent })),
      "23514",
      M.parentClosed,
    );
    expectDbError(
      await pgErrorOf(moveTask(pool, loose, parent)),
      "23514",
      M.parentClosed,
    );
    expectDbError(
      await pgErrorOf(reopenTask(pool, child)),
      "23514",
      M.parentClosed,
    );

    // Reopening the parent first makes all three possible.
    await reopenTask(pool, parent);
    await reopenTask(pool, child);
    await moveTask(pool, loose, parent);

    await cancelTask(pool, loose);
    await cancelTask(pool, child);
    await cancelTask(pool, parent);
    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, boss, { parentId: parent })),
      "23514",
      M.parentClosed,
    );
  });

  it("a task cannot be completed while a subtask is open or on hold", async () => {
    const parent = await insertTask(pool, projectId, boss);
    const child = await insertTask(pool, projectId, boss, { parentId: parent });
    expectDbError(
      await pgErrorOf(completeTask(pool, parent)),
      "23514",
      M.openSubtasks,
    );
    await setTaskStatus(pool, child, "Blocked");
    expectDbError(
      await pgErrorOf(completeTask(pool, parent)),
      "23514",
      M.openSubtasks,
    );
    // A cancelled subtask does not block.
    await cancelTask(pool, child);
    await completeTask(pool, parent);
  });
});

describe("dependencies", () => {
  it("refuse cycles and ancestor/subtask pairs; self-dependencies are refused", async () => {
    const [a, b, c] = [
      await insertTask(pool, projectId, boss),
      await insertTask(pool, projectId, boss),
      await insertTask(pool, projectId, boss),
    ];
    await addDependency(pool, a, b);
    await addDependency(pool, b, c);
    expectDbError(
      await pgErrorOf(addDependency(pool, c, a)),
      "23514",
      M.dependencyCycle,
    );
    expectDbError(
      await pgErrorOf(addDependency(pool, b, a)),
      "23514",
      M.dependencyCycle,
    );
    expectDbError(await pgErrorOf(addDependency(pool, a, a)), "23514");
    // Duplicates are refused by the unique pair.
    expectDbError(await pgErrorOf(addDependency(pool, a, b)), "23505");

    const [top, , bottom] = await chain(3);
    expectDbError(
      await pgErrorOf(addDependency(pool, top, bottom)),
      "23514",
      M.dependencyTree,
    );
    expectDbError(
      await pgErrorOf(addDependency(pool, bottom, top)),
      "23514",
      M.dependencyTree,
    );
  });

  it(`allow at most ${MAX_TASK_DEPENDENCIES} predecessors per task`, async () => {
    const successor = await insertTask(pool, projectId, boss);
    for (let i = 0; i < MAX_TASK_DEPENDENCIES; i += 1) {
      await addDependency(
        pool,
        await insertTask(pool, projectId, boss),
        successor,
      );
    }
    const extra = await insertTask(pool, projectId, boss);
    expectDbError(
      await pgErrorOf(addDependency(pool, extra, successor)),
      "23514",
      M.dependencyLimit,
    );
    // The extra task may still be a predecessor of something else.
    await addDependency(pool, extra, await insertTask(pool, projectId, boss));
  });

  it("are deleted, never changed", async () => {
    const [a, b, c] = [
      await insertTask(pool, projectId, boss),
      await insertTask(pool, projectId, boss),
      await insertTask(pool, projectId, boss),
    ];
    const dep = await addDependency(pool, a, b);
    expectDbError(
      await q(
        "update task_dependency set successor_task_id = $2 where id = $1",
        [dep, c],
      ),
      "42501",
      M.dependencyUpdate,
    );
    await pool.query("delete from task_dependency where id = $1", [dep]);
    expect(await count("select count(*)::int as n from task_dependency")).toBe(
      0,
    );
  });

  it("a task cannot be completed while a predecessor is open or on hold", async () => {
    const pred = await insertTask(pool, projectId, boss);
    const succ = await insertTask(pool, projectId, boss);
    await addDependency(pool, pred, succ);
    expectDbError(
      await pgErrorOf(completeTask(pool, succ)),
      "23514",
      M.openPredecessors,
    );
    await setTaskStatus(pool, pred, "Blocked");
    expectDbError(
      await pgErrorOf(completeTask(pool, succ)),
      "23514",
      M.openPredecessors,
    );
    // Cancelled predecessors do not block.
    await cancelTask(pool, pred);
    await completeTask(pool, succ);
  });
});

describe("task statuses on tasks", () => {
  it("a new task starts open or on hold, with an active status", async () => {
    for (const status of ["Done", "Cancelled"]) {
      expectDbError(
        await pgErrorOf(insertTask(pool, projectId, boss, { status })),
        "23514",
        M.newTaskOpen,
      );
    }
    await insertTask(pool, projectId, boss, { status: "Blocked" });

    await pool.query(
      "insert into task_status (label, category, sort_order, is_active) values ('Paused', 'open', 70, false)",
    );
    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, boss, { status: "Paused" })),
      "23514",
      M.inactiveStatus,
    );
    const t = await insertTask(pool, projectId, boss);
    expectDbError(
      await pgErrorOf(setTaskStatus(pool, t, "Paused")),
      "23514",
      M.inactiveStatus,
    );
  });

  it("a closed task is reopened before it is closed differently", async () => {
    const t = await insertTask(pool, projectId, boss);
    await completeTask(pool, t);
    expectDbError(
      await pgErrorOf(cancelTask(pool, t)),
      "23514",
      M.closedToClosed,
    );
    await reopenTask(pool, t);
    await cancelTask(pool, t);
  });
});

describe("milestones", () => {
  it("start open, are never deleted or moved, and only open ones take tasks", async () => {
    const other = await insertProject(pool, clientId, boss);
    expectDbError(
      await q(
        "insert into milestone (project_id, name, status, completed_at) values ($1, 'Done early', 'completed', now())",
        [projectId],
      ),
      "23514",
      M.newMilestoneOpen,
    );
    const m = await insertMilestone(pool, projectId);
    expectDbError(
      await q("delete from milestone where id = $1", [m]),
      "42501",
      M.milestoneDelete,
    );
    expectDbError(
      await q("update milestone set project_id = $2 where id = $1", [m, other]),
      "42501",
      M.milestoneIdentity,
    );

    const linked = await insertTask(pool, projectId, boss, { milestoneId: m });
    const loose = await insertTask(pool, projectId, boss);
    await setMilestoneStatus(pool, m, "completed");
    expectDbError(
      await pgErrorOf(insertTask(pool, projectId, boss, { milestoneId: m })),
      "23514",
      M.milestoneClosed,
    );
    expectDbError(
      await q("update task set milestone_id = $2 where id = $1", [loose, m]),
      "23514",
      M.milestoneClosed,
    );
    // A task already linked keeps its link and can still be edited.
    await pool.query("update task set name = 'Renamed' where id = $1", [
      linked,
    ]);
  });
});

describe("closed and archived projects", () => {
  it("tasks, milestones, assignments and dependencies of a completed or cancelled project are read-only", async () => {
    const done = await insertTask(pool, projectId, boss);
    const other = await insertTask(pool, projectId, boss);
    const m = await insertMilestone(pool, projectId);
    await setMilestoneStatus(pool, m, "completed");
    await completeTask(pool, done);
    await completeTask(pool, other);
    await completeProject(pool, projectId);

    for (const run of [
      () => insertTask(pool, projectId, boss),
      () => insertMilestone(pool, projectId),
      () =>
        pool.query("update task set name = 'Late edit' where id = $1", [done]),
      () =>
        pool.query("update milestone set name = 'Late edit' where id = $1", [
          m,
        ]),
      () => assignTask(pool, done, boss),
      () => addDependency(pool, done, other),
    ]) {
      expectDbError(await pgErrorOf(run()), "42501", M.closedProject);
    }

    const cancelled = await insertProject(pool, clientId, boss);
    await cancelProject(pool, cancelled);
    expectDbError(
      await pgErrorOf(insertTask(pool, cancelled, boss)),
      "42501",
      M.closedProject,
    );
  });

  it("an archived project or client makes them read-only too", async () => {
    const t = await insertTask(pool, projectId, boss);
    await completeTask(pool, t);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    for (const run of [
      () => insertTask(pool, projectId, boss),
      () => insertMilestone(pool, projectId),
      () => pool.query("update task set name = 'Late edit' where id = $1", [t]),
    ]) {
      expectDbError(await pgErrorOf(run()), "42501", M.archivedProject);
    }

    // A second client whose only project is closed, then archived.
    const { clientId: c2 } = await makeWorld();
    const p2 = await insertProject(pool, c2, boss);
    await completeProject(pool, p2);
    await pool.query(
      "update client set status = 'inactive', deactivated_at = now(), archived_at = now() where id = $1",
      [c2],
    );
    expectDbError(
      await pgErrorOf(insertTask(pool, p2, boss)),
      "42501",
      M.archivedClient,
    );
  });

  it("a project is not completed while open or on-hold tasks or open milestones remain", async () => {
    const t = await insertTask(pool, projectId, boss);
    expectDbError(
      await pgErrorOf(completeProject(pool, projectId)),
      "23514",
      M.projectCompleteOpenTasks,
    );
    await setTaskStatus(pool, t, "Blocked");
    expectDbError(
      await pgErrorOf(completeProject(pool, projectId)),
      "23514",
      M.projectCompleteOpenTasks,
    );
    await setTaskStatus(pool, t, "To Do");
    await completeTask(pool, t);

    const m = await insertMilestone(pool, projectId);
    expectDbError(
      await pgErrorOf(completeProject(pool, projectId)),
      "23514",
      M.projectCompleteOpenMilestones,
    );
    await setMilestoneStatus(pool, m, "cancelled");
    await completeProject(pool, projectId);
  });

  it("a project is cancelled only after its open work; completed records are kept", async () => {
    const done = await insertTask(pool, projectId, boss);
    await completeTask(pool, done);
    const doneMilestone = await insertMilestone(pool, projectId);
    await setMilestoneStatus(pool, doneMilestone, "completed");
    const open = await insertTask(pool, projectId, boss);
    const openMilestone = await insertMilestone(pool, projectId);

    expectDbError(
      await pgErrorOf(cancelProject(pool, projectId)),
      "23514",
      M.projectCancelOpenWork,
    );

    // As the service will do after the user confirms: one transaction.
    expect(
      await tx(async (c) => {
        await cancelTask(c, open);
        await setMilestoneStatus(c, openMilestone, "cancelled");
        await cancelProject(c, projectId);
      }),
    ).toBeNull();

    const { rows } = await pool.query<{
      id: string;
      status_category: string;
      done: boolean;
    }>(
      "select id, status_category, completed_at is not null as done from task where project_id = $1",
      [projectId],
    );
    expect(rows.find((r) => r.id === done)).toMatchObject({
      status_category: "completed",
      done: true,
    });
    expect(rows.find((r) => r.id === open)?.status_category).toBe("cancelled");
    const ms = await pool.query<{ id: string; status: string }>(
      "select id, status from milestone where project_id = $1",
      [projectId],
    );
    expect(Object.fromEntries(ms.rows.map((r) => [r.id, r.status]))).toEqual({
      [doneMilestone]: "completed",
      [openMilestone]: "cancelled",
    });
  });
});

describe("status history", () => {
  it("records creation and each status change with the due date; append-only", async () => {
    const t = await insertTask(pool, projectId, boss, {
      dueDate: "2027-01-31",
    });
    await pool.query("update task set due_date = '2027-02-28' where id = $1", [
      t,
    ]);
    await pool.query("update task set name = 'Renamed' where id = $1", [t]);
    await setTaskStatus(pool, t, "In Progress");

    const { rows } = await pool.query<{
      from_label: string | null;
      from_category: string | null;
      to_label: string;
      to_category: string;
      due: string | null;
    }>(
      `select f.label as from_label, h.from_category, s.label as to_label, h.to_category,
              h.due_date::text as due
         from task_status_change h
         join task_status s on s.id = h.to_status_id
         left join task_status f on f.id = h.from_status_id
        where h.task_id = $1 order by h.changed_at, h.from_status_id nulls first`,
      [t],
    );
    expect(rows).toEqual([
      {
        from_label: null,
        from_category: null,
        to_label: "To Do",
        to_category: "open",
        due: "2027-01-31",
      },
      {
        from_label: "To Do",
        from_category: "open",
        to_label: "In Progress",
        to_category: "open",
        due: "2027-02-28",
      },
    ]);

    expectDbError(
      await q("update task_status_change set changed_at = now()"),
      "42501",
      M.historyAppendOnly,
    );
    expectDbError(
      await q("delete from task_status_change"),
      "42501",
      M.historyAppendOnly,
    );
  });
});

describe("task status administration", () => {
  it("statuses are never deleted and keep their category; every category keeps an active status and one default", async () => {
    expectDbError(
      await q("delete from task_status where label = 'In Review'"),
      "42501",
      M.statusDelete,
    );
    expectDbError(
      await q(
        "update task_status set category = 'on_hold' where label = 'In Review'",
      ),
      "42501",
      M.statusCategory,
    );
    expectDbError(
      await q("update task_status set is_active = false where label = 'Done'"),
      "23514",
      M.statusSetActive,
    );
    expectDbError(
      await q(
        "update task_status set is_default = false where label = 'To Do'",
      ),
      "23514",
      M.statusSetDefault,
    );
    expectDbError(
      await q(
        "insert into task_status (label, category, sort_order, is_default) values ('Second Default', 'open', 80, true)",
      ),
      "23505",
    );
    // Moving the default in one transaction is fine.
    expect(
      await tx(async (c) => {
        await c.query(
          "update task_status set is_default = false where label = 'To Do'",
        );
        await c.query(
          "update task_status set is_default = true where label = 'In Progress'",
        );
      }),
    ).toBeNull();
  });
});

describe("REPEATABLE READ", () => {
  it("is refused where a check needs a fresh snapshot", async () => {
    const parent = await insertTask(pool, projectId, boss);
    const pred = await insertTask(pool, projectId, boss);
    const plain = await insertTask(pool, projectId, boss);
    const member = await person("RR Member");
    await pool.query(
      "insert into project_assignment (project_id, user_id) values ($1, $2)",
      [projectId, member],
    );
    const empty = await insertProject(pool, clientId, boss);

    const cases: [string, Parameters<typeof tx>[0]][] = [
      ["subtask", (c) => insertTask(c, projectId, boss, { parentId: parent })],
      ["completion", (c) => completeTask(c, plain)],
      ["dependency", (c) => addDependency(c, pred, plain)],
      ["project completion", (c) => completeProject(c, empty)],
      [
        "deactivation",
        (c) =>
          c.query(
            "update employee set status = 'inactive', deactivated_at = now() where user_id = $1",
            [member],
          ),
      ],
      // Deferred checks at commit.
      ["ownership check", (c) => insertTask(c, projectId, boss)],
      [
        "status set check",
        (c) =>
          c.query(
            "update task_status set color = 'teal' where label = 'In Review'",
          ),
      ],
    ];
    for (const [name, fn] of cases) {
      const err = await tx(fn, "REPEATABLE READ");
      expect(err?.code, name).toBe("0A000");
    }
    // Nothing was written.
    expect(
      await count("select count(*)::int as n from task where project_id = $1", [
        projectId,
      ]),
    ).toBe(3);
  });
});

describe("migration text", () => {
  it("seeds the default statuses from the constants, and every message is raised by the migration", async () => {
    for (const s of DEFAULT_TASK_STATUSES) {
      expect(MIGRATION).toContain(
        `('${s.label}', '${s.category}', '${s.color}', ${s.sortOrder}, ${s.isDefault})`,
      );
    }
    const { rows } = await pool.query<{
      label: string;
      category: string;
      color: string;
      sortOrder: number;
      isDefault: boolean;
    }>(
      `select label, category, color, sort_order as "sortOrder", is_default as "isDefault"
         from task_status order by sort_order`,
    );
    expect(rows).toEqual(DEFAULT_TASK_STATUSES.map((s) => ({ ...s })));

    for (const [key, message] of Object.entries(M)) {
      expect(MIGRATION, key).toContain(`'${message.replace(/'/g, "''")}'`);
    }
  });
});
