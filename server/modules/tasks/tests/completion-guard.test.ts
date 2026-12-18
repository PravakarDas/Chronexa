// Migration 0012 (approved 2026-12-18): the database refuses to complete a
// task while any open or on-hold descendant exists, at any depth, including
// below cancelled subtasks. 0009's checks are unchanged; 0012 adds a second
// BEFORE UPDATE trigger that runs after "task_guard" (name order) and allows
// completion only in READ COMMITTED transactions.
//
// Concurrency cases run the completion itself against inserts, reopenings
// and moves, in both orders, at the parent and deeper in the tree.
// Deterministic: a waiting transaction is detected with waitUntilBlocked,
// never a sleep. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  openConnection,
  releaseConnections,
  waitUntilBlocked,
} from "@/test/locks";
import {
  TASK_COMPLETION_DB_MESSAGES as C,
  TASK_DB_MESSAGES as M,
} from "../constants";
import {
  cancelTask,
  completeTask,
  expectDbError,
  expectNoDeadlock,
  insertProject,
  insertTask,
  makeWorld,
  moveTask,
  race,
  reopenTask,
  setTaskStatus,
  taskRow,
  tx,
} from "./helpers";

const MIGRATION = readFileSync(
  join(process.cwd(), "db/migrations/0012_task_completion_descendants.sql"),
  "utf8",
);

/**
 * Read-only pre-application check (also in DATABASE.md): completed tasks
 * that already have an open or on-hold descendant at any depth. 0012 never
 * changes such rows.
 */
const INCONSISTENT_COMPLETED_TASKS_SQL = `
  with recursive down(root_id, id, depth) as (
    select t.id, c.id, 1
      from task t join task c on c.parent_task_id = t.id
     where t.status_category = 'completed'
    union all
    select down.root_id, c.id, down.depth + 1
      from task c join down on c.parent_task_id = down.id
     where down.depth < 11
  )
  select down.root_id as task_id, count(*)::int as open_descendants
    from down join task d on d.id = down.id
   where d.status_category in ('open', 'on_hold')
   group by down.root_id
   order by down.root_id`;

type Step = (c: PoolClient) => Promise<unknown>;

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

const add = (parentId?: string, status?: string) =>
  insertTask(pool, projectId, boss, {
    ...(parentId ? { parentId } : {}),
    ...(status ? { status } : {}),
  });
const completing =
  (id: string): Step =>
  (c) =>
    completeTask(c, id);
const status = async (id: string) => (await taskRow(id)).status_category;

/** P (top level) → X → G, all open. */
async function family() {
  const p = await add();
  const x = await add(p);
  const g = await add(x);
  return { p, x, g };
}

async function refusedOpen(id: string) {
  expectDbError(await tx(completing(id)), "23514", M.openSubtasks);
  expect(await status(id)).not.toBe("completed");
}

// ---------------------------------------------------------------- the file

describe("migration 0012", () => {
  it("adds one function and one trigger, and replaces, changes or grants nothing else", () => {
    expect(MIGRATION).toContain(
      'CREATE FUNCTION "chronexa_task_open_descendants_guard"()',
    );
    expect(MIGRATION).toContain('CREATE TRIGGER "task_guard_open_descendants"');
    expect(MIGRATION).toMatch(/BEFORE UPDATE ON "task"/);
    expect(MIGRATION).not.toMatch(/CREATE OR REPLACE/i);
    expect(MIGRATION).not.toMatch(/\bDROP\s/i);
    expect(MIGRATION).not.toMatch(/^\s*[^-\s].*SECURITY DEFINER/im);
    expect(MIGRATION).not.toMatch(
      /\b(DELETE FROM|TRUNCATE|GRANT|REVOKE|INSERT INTO)\b/i,
    );
    expect(MIGRATION).not.toMatch(/\bUPDATE\s+"?task"?\s+SET\b/i);
    expect(MIGRATION).toContain(`'${M.openSubtasks}'`);
    expect(MIGRATION).toContain(`'${C.isolation}'`);
    expect(C.openSubtasks).toBe(M.openSubtasks);
  });

  it("the trigger exists once, runs after task_guard and only on completion", async () => {
    const { rows } = await pool.query<{ tgname: string; def: string }>(
      `select tgname, pg_get_triggerdef(oid) as def from pg_trigger
        where tgrelid = 'task'::regclass and not tgisinternal
          and tgname in ('task_guard', 'task_guard_open_descendants')
        order by tgname`,
    );
    // PostgreSQL fires BEFORE triggers of one event in name order.
    expect(rows.map((r) => r.tgname)).toEqual([
      "task_guard",
      "task_guard_open_descendants",
    ]);
    expect(rows[1].def).toMatch(
      /BEFORE UPDATE ON (public\.)?task FOR EACH ROW WHEN/,
    );
    expect(rows[1].def).toContain("completed");
    const { rows: fn } = await pool.query<{ prosecdef: boolean }>(
      "select prosecdef from pg_proc where proname = 'chronexa_task_open_descendants_guard'",
    );
    expect(fn).toEqual([{ prosecdef: false }]);
  });
});

// ---------------------------------------------------------------- direct SQL

describe("completing with descendants (direct SQL)", () => {
  it("a direct open subtask blocks (0009, same message)", async () => {
    const p = await add();
    await add(p);
    await refusedOpen(p);
  });

  it("an open grandchild blocks", async () => {
    const { p, x, g } = await family();
    await refusedOpen(p);
    await completeTask(pool, g);
    await refusedOpen(p); // x still open
    await completeTask(pool, x);
    expect(await tx(completing(p))).toBeNull();
  });

  it("an open grandchild below a cancelled subtask blocks", async () => {
    const { p, x, g } = await family();
    await cancelTask(pool, x); // keeps g open
    await refusedOpen(p);
    await completeTask(pool, g);
    expect(await tx(completing(p))).toBeNull();
  });

  it("an on-hold descendant blocks", async () => {
    const { p, x, g } = await family();
    await setTaskStatus(pool, g, "Blocked");
    await cancelTask(pool, x);
    await refusedOpen(p);
    await cancelTask(pool, g);
    expect(await tx(completing(p))).toBeNull();
  });

  it("a fully closed tree does not block", async () => {
    const { p, x, g } = await family();
    const g2 = await add(x);
    await completeTask(pool, g);
    await cancelTask(pool, g2);
    await completeTask(pool, x);
    expect(await tx(completing(p))).toBeNull();
    expect(await status(p)).toBe("completed");
  });

  it("checks the deepest level of the 10-level maximum, which stays unchanged", async () => {
    const chain = [await add()];
    for (let level = 2; level <= 10; level += 1)
      chain.push(await add(chain.at(-1)));
    // An 11th level is still refused (0009).
    expectDbError(
      await tx((c) => insertTask(c, projectId, boss, { parentId: chain[9] })),
      "23514",
      M.treeDepth,
    );
    // Levels 2-9 cancelled (each keeps its open subtasks): only level 10 open.
    for (const id of chain.slice(1, 9)) await cancelTask(pool, id);
    await refusedOpen(chain[0]);
    await completeTask(pool, chain[9]);
    expect(await tx(completing(chain[0]))).toBeNull();
  });

  it("other updates of a task with open descendants are not affected", async () => {
    const { p, x } = await family();
    await cancelTask(pool, x);
    expect(
      await tx((c) =>
        c.query(
          "update task set name = 'Renamed synthetic', version = version + 1 where id = $1",
          [p],
        ),
      ),
    ).toBeNull();
    expect(await tx((c) => setTaskStatus(c, p, "In Progress"))).toBeNull();
    expect(await tx((c) => setTaskStatus(c, p, "Blocked"))).toBeNull();
    expect(await tx((c) => cancelTask(c, p))).toBeNull(); // cancelling keeps them
  });
});

// ---------------------------------------------------------------- isolation

describe("isolation levels", () => {
  it("READ COMMITTED completion sees work committed while it waited for the row lock", async () => {
    const p = await add();
    let child = "";
    const r = await race(async (c) => {
      child = await insertTask(c, projectId, boss, { parentId: p });
    }, completing(p));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
    expectNoDeadlock(r);
    expect(await status(child)).toBe("open");
  });

  it("REPEATABLE READ stays refused by 0009", async () => {
    const p = await add();
    expect((await tx(completing(p), "REPEATABLE READ"))?.code).toBe("0A000");
    expect(await status(p)).toBe("open");
  });

  it("SERIALIZABLE completion is refused: its snapshot would miss a READ COMMITTED subtask", async () => {
    const p = await add();
    const s = await openConnection();
    await s.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await s.client.query("select count(*) from task"); // the snapshot is taken
    // A READ COMMITTED transaction adds an open subtask and commits.
    await add(p);
    const err = await completeTask(s.client, p).then(
      () => null,
      (e: { code?: string; message: string }) => e,
    );
    await s.client.query("ROLLBACK");
    expectDbError(err, "0A000", C.isolation);
    expect(await status(p)).toBe("open");
    // Also without any subtask: completion is READ COMMITTED only.
    const lone = await add();
    const t = await openConnection();
    await t.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    const lonely = await completeTask(t.client, lone).then(
      () => null,
      (e: { code?: string; message: string }) => e,
    );
    await t.client.query("ROLLBACK");
    expectDbError(lonely, "0A000", C.isolation);
  });

  it("other updates still work in SERIALIZABLE", async () => {
    const p = await add();
    const s = await openConnection();
    await s.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await s.client.query(
      "update task set name = 'Serializable rename', version = version + 1 where id = $1",
      [p],
    );
    await s.client.query("COMMIT");
    expect(
      (await pool.query("select name from task where id = $1", [p])).rows[0]
        .name,
    ).toBe("Serializable rename");
  });
});

// ---------------------------------------------------------------- races at the parent

describe("completion races with changes directly under the task", () => {
  it("completion first: a subtask insert waits and is refused", async () => {
    const p = await add();
    const r = await race(completing(p), (c) =>
      insertTask(c, projectId, boss, { parentId: p }),
    );
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.parentClosed);
    expectNoDeadlock(r);
  });

  it("insert first: the completion waits and is refused", async () => {
    const p = await add();
    const r = await race(
      (c) => insertTask(c, projectId, boss, { parentId: p }),
      completing(p),
    );
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
    expectNoDeadlock(r);
  });

  it("completion first: reopening a subtask waits and is refused", async () => {
    const p = await add();
    const child = await add(p);
    await completeTask(pool, child);
    const r = await race(completing(p), (c) => reopenTask(c, child));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.parentClosed);
    expectNoDeadlock(r);
    expect(await status(child)).toBe("completed");
  });

  it("reopening first: the completion waits and is refused", async () => {
    const p = await add();
    const child = await add(p);
    await completeTask(pool, child);
    const r = await race((c) => reopenTask(c, child), completing(p));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
    expectNoDeadlock(r);
  });

  it("completion first: moving an open task under it waits and is refused", async () => {
    const p = await add();
    const y = await add();
    const r = await race(completing(p), (c) => moveTask(c, y, p));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.parentClosed);
    expectNoDeadlock(r);
  });

  it("move first: the completion waits and is refused", async () => {
    const p = await add();
    const y = await add();
    const r = await race((c) => moveTask(c, y, p), completing(p));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
    expectNoDeadlock(r);
  });

  it("moving a cancelled subtree that keeps an open task under the completing task is refused", async () => {
    const p = await add();
    const k = await add();
    const kept = await add(k);
    await cancelTask(pool, k); // k cancelled, kept open below it
    const r = await race((c) => moveTask(c, k, p), completing(p));
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.openSubtasks);
    expectNoDeadlock(r);
    expect(await status(kept)).toBe("open");
  });
});

// ---------------------------------------------------------------- races deeper down

/**
 * Three transactions: `change` (uncommitted) makes a task open below X, a
 * child of P; a second transaction cancels X and must wait for it; P's
 * completion runs meanwhile and after each commit. P is never completed.
 */
async function deepRace(x: string, p: string, change: Step) {
  const a = await openConnection();
  const b = await openConnection();
  await a.client.query("BEGIN");
  await change(a.client);
  await b.client.query("BEGIN");
  const cancelling = cancelTask(b.client, x);
  await waitUntilBlocked(b.pid);
  // While both are in flight: X is still open for every snapshot.
  await refusedOpen(p);
  await a.client.query("COMMIT");
  await cancelling;
  // X's cancellation is not committed yet: X still open.
  await refusedOpen(p);
  await b.client.query("COMMIT");
  // X cancelled after the change committed: P's check sees the change.
  await refusedOpen(p);
  expect(await status(x)).toBe("cancelled");
}

describe("completion races with changes below a descendant", () => {
  it("a subtask inserted under X while X is cancelled", async () => {
    const { p, x, g } = await family();
    await completeTask(pool, g);
    let added = "";
    await deepRace(x, p, async (c) => {
      added = await insertTask(c, projectId, boss, { parentId: x });
    });
    expect(await status(added)).toBe("open");
  });

  it("a grandchild reopened under X while X is cancelled", async () => {
    const { p, x, g } = await family();
    await completeTask(pool, g);
    await deepRace(x, p, (c) => reopenTask(c, g));
    expect(await status(g)).toBe("open");
  });

  it("an open task moved under X while X is cancelled", async () => {
    const { p, x, g } = await family();
    await completeTask(pool, g);
    const y = await add();
    await deepRace(x, p, (c) => moveTask(c, y, x));
    expect((await taskRow(y)).parent_task_id).toBe(x);
  });

  it("once P is completed, nothing can become open below it", async () => {
    const { p, x, g } = await family();
    await completeTask(pool, g);
    await completeTask(pool, x);
    expect(await tx(completing(p))).toBeNull();
    expectDbError(
      await tx((c) => insertTask(c, projectId, boss, { parentId: x })),
      "23514",
      M.parentClosed,
    );
    expectDbError(await tx((c) => reopenTask(c, g)), "23514", M.parentClosed);
    expectDbError(await tx((c) => reopenTask(c, x)), "23514", M.parentClosed);
    const y = await add();
    expectDbError(await tx((c) => moveTask(c, y, x)), "23514", M.parentClosed);
    expect((await pool.query(INCONSISTENT_COMPLETED_TASKS_SQL)).rows).toEqual(
      [],
    );
  });
});

// ---------------------------------------------------------------- history

describe("existing inconsistent records", () => {
  const TRIGGER_STATE_SQL = `select tgenabled from pg_trigger
     where tgrelid = 'task'::regclass and tgname = 'task_guard_open_descendants'`;
  const SNAPSHOT_SQL = `select id, version, status_id, status_category, parent_task_id,
       name, completed_at, cancelled_at, updated_at, xmin::text as xmin
     from task order by id`;

  it("are found by the read-only check query and never modified", async () => {
    const { p, x, g } = await family();
    await cancelTask(pool, x);
    const client = await pool.connect();
    let broken = false;
    try {
      // Simulate a row completed before 0012. Everything below happens in
      // one transaction that is always rolled back.
      await client.query("BEGIN");
      await client.query(
        'ALTER TABLE "task" DISABLE TRIGGER "task_guard_open_descendants"',
      );
      await completeTask(client, p);
      // The completion queued 0009's deferred constraint checks; ALTER TABLE
      // is refused while such events are pending. Run them now (the same
      // checks, earlier, not skipped), then enable the guard again so the
      // rest of the scenario runs with it.
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query(
        'ALTER TABLE "task" ENABLE TRIGGER "task_guard_open_descendants"',
      );
      expect((await client.query(TRIGGER_STATE_SQL)).rows).toEqual([
        { tgenabled: "O" },
      ]);

      // The inspection query finds the record and changes nothing.
      const before = (await client.query(SNAPSHOT_SQL)).rows;
      const { rows } = await client.query<{
        task_id: string;
        open_descendants: number;
      }>(INCONSISTENT_COMPLETED_TASKS_SQL);
      expect(rows).toEqual([{ task_id: p, open_descendants: 1 }]);
      expect((await client.query(SNAPSHOT_SQL)).rows).toEqual(before);
      expect(INCONSISTENT_COMPLETED_TASKS_SQL).not.toMatch(
        /\b(insert|update|delete|truncate|alter|drop|create|grant|for\s+(update|share))\b/i,
      );

      // With the guard enabled, unrelated updates of that row still work;
      // the record is never "repaired".
      await client.query(
        "update task set name = 'Still completed', version = version + 1 where id = $1",
        [p],
      );
      const after = await client.query(
        "select status_category from task where id = $1",
        [p],
      );
      expect(after.rows[0].status_category).toBe("completed");
      const child = await client.query(
        "select status_category from task where id = $1",
        [g],
      );
      expect(child.rows[0].status_category).toBe("open");
    } finally {
      // Always rolled back (restores the trigger state and the row); a
      // connection that cannot roll back is destroyed, not reused.
      await client.query("ROLLBACK").catch(() => {
        broken = true;
      });
      client.release(broken);
    }
    // After cleanup: the guard is enabled and no inconsistent row remains.
    expect((await pool.query(TRIGGER_STATE_SQL)).rows).toEqual([
      { tgenabled: "O" },
    ]);
    expect((await pool.query(INCONSISTENT_COMPLETED_TASKS_SQL)).rows).toEqual(
      [],
    );
    expect((await taskRow(p)).status_category).toBe("open");
  });
});
