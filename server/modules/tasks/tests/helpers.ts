// Shared setup for the task database tests (migration 0009). Synthetic data
// only. T2 adds no task services, so tasks, milestones, assignments and
// dependencies are written with plain SQL here, as a direct database client
// would. The "service-shaped" helpers (changeProjectOwnerSql, removeFromTeamSql,
// deactivateSql) follow the lock and write order that the T7 services will
// use, so the concurrency tests exercise the planned transactions.
import type { PoolClient } from "pg";
import { expect } from "vitest";
import { pool } from "@/db";
import { createEmployee } from "@/test/fixtures";
import { openConnection, pgErrorOf, waitUntilBlocked } from "@/test/locks";
import { FULL, employeeWith, makeClient } from "../../projects/tests/helpers";

/** A pool or a dedicated connection. */
export type Sql = Pick<PoolClient, "query">;

export const OPEN_SQL = "('open', 'on_hold')";

let counter = 0;
const next = () => (counter += 1);

/** An employee who can create clients, and a client to hang projects on. */
export async function makeWorld() {
  const boss = await employeeWith(FULL, "Task Boss");
  const { clientId } = await makeClient(boss.actor);
  return { boss: boss.user.id, clientId };
}

/** A new active employee (no permissions needed for database rules). */
export async function person(name = "Task Person"): Promise<string> {
  return (await createEmployee("developer", { name })).id;
}

export async function insertProject(
  c: Sql,
  clientId: string,
  ownerId: string,
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    `insert into project (name, client_id, owner_user_id, status_id, status_category, created_by, updated_by)
     select $3, $1, $2, s.id, s.category, $2, $2 from project_status s where s.is_default
     returning id`,
    [clientId, ownerId, `Task Project ${next()}`],
  );
  return rows[0].id;
}

export async function joinTeam(
  c: Sql,
  projectId: string,
  userId: string,
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    "insert into project_assignment (project_id, user_id) values ($1, $2) returning id",
    [projectId, userId],
  );
  return rows[0].id;
}

export interface TaskOpts {
  parentId?: string | null;
  milestoneId?: string | null;
  status?: string;
  dueDate?: string | null;
  name?: string;
}

export async function insertTask(
  c: Sql,
  projectId: string,
  ownerId: string,
  opts: TaskOpts = {},
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    `insert into task (project_id, parent_task_id, milestone_id, name, status_id, status_category,
                       owner_user_id, due_date, created_by, updated_by)
     select $1, $2, $3, $4, s.id, s.category, $5, $6, $5, $5 from task_status s where s.label = $7
     returning id`,
    [
      projectId,
      opts.parentId ?? null,
      opts.milestoneId ?? null,
      opts.name ?? `Synthetic Task ${next()}`,
      ownerId,
      opts.dueDate ?? null,
      opts.status ?? "To Do",
    ],
  );
  if (!rows[0]) throw new Error(`No task status ${opts.status}`);
  return rows[0].id;
}

/** Moves a task to a status by label, with consistent completion columns. */
export function setTaskStatus(c: Sql, taskId: string, label: string) {
  return c.query(
    `update task set status_id = s.id, status_category = s.category,
       completed_at = case when s.category = 'completed' then now() end,
       completed_by = case when s.category = 'completed' then task.owner_user_id end,
       cancelled_at = case when s.category = 'cancelled' then now() end,
       cancelled_by = case when s.category = 'cancelled' then task.owner_user_id end,
       updated_by = task.owner_user_id, version = task.version + 1
     from task_status s where s.label = $2 and task.id = $1`,
    [taskId, label],
  );
}

export const completeTask = (c: Sql, id: string) =>
  setTaskStatus(c, id, "Done");
export const cancelTask = (c: Sql, id: string) =>
  setTaskStatus(c, id, "Cancelled");
export const reopenTask = (c: Sql, id: string) => setTaskStatus(c, id, "To Do");

export function moveTask(c: Sql, taskId: string, parentId: string | null) {
  return c.query(
    "update task set parent_task_id = $2, version = version + 1 where id = $1",
    [taskId, parentId],
  );
}

export async function insertMilestone(
  c: Sql,
  projectId: string,
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    "insert into milestone (project_id, name) values ($1, $2) returning id",
    [projectId, `Synthetic Milestone ${next()}`],
  );
  return rows[0].id;
}

export function setMilestoneStatus(
  c: Sql,
  id: string,
  status: "open" | "completed" | "cancelled",
) {
  return c.query(
    `update milestone set status = $2::text::milestone_status,
       completed_at = case when $2::text = 'completed' then now() end,
       cancelled_at = case when $2::text = 'cancelled' then now() end,
       version = version + 1
     where id = $1`,
    [id, status],
  );
}

export async function assignTask(
  c: Sql,
  taskId: string,
  userId: string,
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    `insert into task_assignment (task_id, project_id, user_id)
     select id, project_id, $2 from task where id = $1 returning id`,
    [taskId, userId],
  );
  return rows[0].id;
}

export async function addDependency(
  c: Sql,
  predecessorId: string,
  successorId: string,
): Promise<string> {
  const { rows } = await c.query<{ id: string }>(
    `insert into task_dependency (project_id, predecessor_task_id, successor_task_id)
     select project_id, $1, $2 from task where id = $1 returning id`,
    [predecessorId, successorId],
  );
  return rows[0].id;
}

/** Moves a project to a status by label, with consistent lifecycle columns. */
export function setProjectStatus(c: Sql, projectId: string, label: string) {
  return c.query(
    `update project set status_id = s.id, status_category = s.category,
       completed_at = case when s.category = 'completed' then now() end,
       actual_completion_date = case when s.category = 'completed' then current_date end,
       completed_by = case when s.category = 'completed' then project.owner_user_id end,
       cancelled_at = case when s.category = 'cancelled' then now() end,
       cancelled_by = case when s.category = 'cancelled' then project.owner_user_id end,
       cancellation_reason = null,
       updated_by = project.owner_user_id, version = project.version + 1
     from project_status s where s.label = $2 and project.id = $1`,
    [projectId, label],
  );
}

export const completeProject = (c: Sql, id: string) =>
  setProjectStatus(c, id, "Completed");
export const cancelProject = (c: Sql, id: string) =>
  setProjectStatus(c, id, "Cancelled");
export const reopenProject = (c: Sql, id: string) =>
  setProjectStatus(c, id, "In Progress");

export function archiveProject(c: Sql, id: string) {
  return c.query(
    "update project set archived_at = now(), archived_by = owner_user_id, version = version + 1 where id = $1",
    [id],
  );
}

/** A restore only restores (migration 0008). */
export function restoreProject(c: Sql, id: string) {
  return c.query(
    "update project set archived_at = null, archived_by = null, version = version + 1 where id = $1",
    [id],
  );
}

/** Plain deactivation of the employee row only (no transfers). */
export function deactivateRow(c: Sql, userId: string) {
  return c.query(
    "update employee set status = 'inactive', deactivated_at = now(), version = version + 1 where user_id = $1",
    [userId],
  );
}

/**
 * Project owner change as the service will do it: lock the project, change
 * the owner, then pass the previous owner's open tasks to the new owner
 * unless the previous owner is still a current team member.
 */
export async function changeProjectOwnerSql(
  c: Sql,
  projectId: string,
  newOwnerId: string,
  actorId: string,
) {
  const { rows } = await c.query<{ owner_user_id: string }>(
    "select owner_user_id from project where id = $1 for update",
    [projectId],
  );
  const previous = rows[0].owner_user_id;
  await c.query(
    "update project set owner_user_id = $2, updated_by = $3, version = version + 1 where id = $1",
    [projectId, newOwnerId, actorId],
  );
  await c.query(
    `update task set owner_user_id = $2, updated_by = $3, version = version + 1
      where project_id = $1 and owner_user_id = $4 and status_category in ${OPEN_SQL}
        and not exists (select 1 from project_assignment a
                         where a.project_id = $1 and a.user_id = $4 and a.removed_at is null)`,
    [projectId, newOwnerId, actorId, previous],
  );
}

/**
 * Team removal as the service will do it: lock the project, record the
 * removal, then (unless the employee is the project owner, who stays
 * eligible) end their task assignments and pass their open tasks to the
 * project owner. The removal comes first so that, in a completed or
 * cancelled project, the assignment ends of a no-longer-eligible employee
 * are allowed.
 */
export async function removeFromTeamSql(
  c: Sql,
  projectId: string,
  userId: string,
  actorId: string,
) {
  const { rows } = await c.query<{ owner_user_id: string }>(
    "select owner_user_id from project where id = $1 for update",
    [projectId],
  );
  const owner = rows[0].owner_user_id;
  await c.query(
    `update project_assignment set removed_at = now(), removed_by = $3
      where project_id = $1 and user_id = $2 and removed_at is null`,
    [projectId, userId, actorId],
  );
  if (owner === userId) return;
  await c.query(
    `update task_assignment set removed_at = now(), removed_by = $3
      where project_id = $1 and user_id = $2 and removed_at is null`,
    [projectId, userId, actorId],
  );
  await c.query(
    `update task set owner_user_id = $4, updated_by = $3, version = version + 1
      where project_id = $1 and owner_user_id = $2 and status_category in ${OPEN_SQL}`,
    [projectId, userId, actorId, owner],
  );
}

/**
 * Employee deactivation as the service will do it (plan C3, lock order):
 * 1. non-archived projects the employee owns FOR UPDATE, then the other
 *    non-archived projects where they own open tasks or hold current task
 *    assignments FOR SHARE (id order);
 * 2. their open tasks and current task assignments in non-archived projects
 *    FOR UPDATE (id order);
 * 3. employee rows last, in id order: the replacement FOR SHARE, the
 *    employee FOR UPDATE.
 * Then: owned non-archived projects pass to the replacement, open tasks pass
 * to their project owner, the employee becomes inactive, and their current
 * task assignments in non-archived projects end. Archived projects are never
 * touched.
 */
export async function deactivateSql(
  c: Sql,
  userId: string,
  replacementId: string | null,
  actorId: string,
) {
  await c.query(
    "select id from project where owner_user_id = $1 and archived_at is null order by id for update",
    [userId],
  );
  await c.query(
    `select p.id from project p
      where p.archived_at is null and p.owner_user_id <> $1
        and (exists (select 1 from task t where t.project_id = p.id and t.owner_user_id = $1
                       and t.status_category in ${OPEN_SQL})
             or exists (select 1 from task_assignment a where a.project_id = p.id and a.user_id = $1
                          and a.removed_at is null))
      order by p.id for share`,
    [userId],
  );
  await c.query(
    `select t.id from task t join project p on p.id = t.project_id
      where p.archived_at is null and t.owner_user_id = $1 and t.status_category in ${OPEN_SQL}
      order by t.id for update of t`,
    [userId],
  );
  await c.query(
    `select a.id from task_assignment a join project p on p.id = a.project_id
      where p.archived_at is null and a.user_id = $1 and a.removed_at is null
      order by a.id for update of a`,
    [userId],
  );
  for (const id of [userId, replacementId]
    .filter((x): x is string => !!x)
    .sort()) {
    await c.query(
      `select 1 from employee where user_id = $1 for ${id === userId ? "update" : "share"}`,
      [id],
    );
  }
  if (replacementId) {
    await c.query(
      `update project set owner_user_id = $2, updated_by = $3, version = version + 1
        where owner_user_id = $1 and archived_at is null`,
      [userId, replacementId, actorId],
    );
  }
  await c.query(
    `update task t set owner_user_id = p.owner_user_id, updated_by = $2, version = t.version + 1
       from project p
      where p.id = t.project_id and p.archived_at is null and t.owner_user_id = $1
        and t.status_category in ${OPEN_SQL} and p.owner_user_id <> $1`,
    [userId, actorId],
  );
  await c.query(
    `update employee set status = 'inactive', deactivated_at = now(), deactivated_by = $2,
            version = version + 1
      where user_id = $1`,
    [userId, actorId],
  );
  await c.query(
    `update task_assignment a set removed_at = now(), removed_by = $2
       from project p
      where p.id = a.project_id and p.archived_at is null and a.user_id = $1 and a.removed_at is null`,
    [userId, actorId],
  );
}

/**
 * Every violation of the ownership rules (C3) in non-archived projects:
 * open tasks with an ineligible owner, current assignees of open tasks who
 * are ineligible, and non-archived projects whose owner is inactive.
 */
export async function ownershipViolations(): Promise<
  { kind: string; id: string }[]
> {
  const { rows } = await pool.query<{ kind: string; id: string }>(
    `select 'task_owner' as kind, t.id::text as id from task t join project p on p.id = t.project_id
      where p.archived_at is null and t.status_category in ${OPEN_SQL}
        and not chronexa_task_owner_eligible(t.project_id, t.owner_user_id)
     union all
     select 'assignee', a.id::text from task_assignment a
       join task t on t.id = a.task_id join project p on p.id = a.project_id
      where p.archived_at is null and a.removed_at is null and t.status_category in ${OPEN_SQL}
        and not chronexa_task_owner_eligible(a.project_id, a.user_id)
     union all
     select 'project_owner', p.id::text from project p join employee e on e.user_id = p.owner_user_id
      where p.archived_at is null and e.status <> 'active'`,
  );
  return rows;
}

/** Every stored row of one project and its task records, for equality checks. */
export async function projectSnapshot(projectId: string): Promise<unknown> {
  const q = async (sql: string) =>
    (await pool.query<{ j: unknown }>(sql, [projectId])).rows.map((r) => r.j);
  return {
    project: await q("select to_jsonb(p) as j from project p where p.id = $1"),
    tasks: await q(
      "select to_jsonb(t) as j from task t where t.project_id = $1 order by t.id",
    ),
    assignments: await q(
      "select to_jsonb(a) as j from task_assignment a where a.project_id = $1 order by a.id",
    ),
    milestones: await q(
      "select to_jsonb(m) as j from milestone m where m.project_id = $1 order by m.id",
    ),
    history: await q(
      "select to_jsonb(h) as j from task_status_change h where h.project_id = $1 order by h.id",
    ),
    team: await q(
      "select to_jsonb(a) as j from project_assignment a where a.project_id = $1 order by a.id",
    ),
  };
}

export async function taskRow(id: string) {
  const { rows } = await pool.query<{
    owner_user_id: string;
    status_category: string;
    parent_task_id: string | null;
  }>(
    "select owner_user_id, status_category, parent_task_id from task where id = $1",
    [id],
  );
  return rows[0];
}

export async function projectOwner(id: string): Promise<string> {
  const { rows } = await pool.query<{ owner_user_id: string }>(
    "select owner_user_id from project where id = $1",
    [id],
  );
  return rows[0].owner_user_id;
}

export async function employeeStatus(userId: string): Promise<string> {
  const { rows } = await pool.query<{ status: string }>(
    "select status from employee where user_id = $1",
    [userId],
  );
  return rows[0].status;
}

export async function currentAssignments(userId: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    "select count(*)::int as n from task_assignment where user_id = $1 and removed_at is null",
    [userId],
  );
  return rows[0].n;
}

type Step = (c: PoolClient) => Promise<unknown>;
export type PgError = { code?: string; message: string } | null;

/**
 * Runs `fn` in one transaction on its own connection (released afterwards)
 * and commits, so deferred checks run. Returns the database error, or null.
 */
export async function tx(
  fn: Step,
  isolation: "READ COMMITTED" | "REPEATABLE READ" = "READ COMMITTED",
): Promise<PgError> {
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    const err = await pgErrorOf(
      (async () => {
        await fn(client);
        await client.query("COMMIT");
      })(),
    );
    if (err) await client.query("ROLLBACK").catch(() => {});
    return err;
  } finally {
    client.release();
  }
}

/** The error has this SQLSTATE and, when given, exactly this message. */
export function expectDbError(err: PgError, code: string, message?: string) {
  expect(err, `expected ${code} ${message ?? ""}`).not.toBeNull();
  expect(err?.code).toBe(code);
  if (message !== undefined) expect(err?.message).toBe(message);
}

/** Neither side of a race ended in a deadlock. */
export function expectNoDeadlock(r: { first: PgError; second: PgError }) {
  expect(r.first?.code).not.toBe("40P01");
  expect(r.second?.code).not.toBe("40P01");
}

/**
 * Deterministic race: `first` runs (uncommitted) on one connection; `second`
 * starts on another connection and must block on a lock held by `first`
 * (waitUntilBlocked, never a sleep); then `first` commits and `second`
 * finishes and commits. Commits are included, so deferred checks count.
 * Returns each side's database error (null = committed). A deadlock would
 * surface as code 40P01.
 */
export async function race(
  first: Step,
  second: Step,
): Promise<{ first: PgError; second: PgError }> {
  const a = await openConnection();
  const b = await openConnection();
  await a.client.query("BEGIN");
  const firstRun = await pgErrorOf(first(a.client));
  if (firstRun) {
    await a.client.query("ROLLBACK");
    throw new Error(
      `The first transaction failed before the race: ${firstRun.message}`,
    );
  }
  await b.client.query("BEGIN");
  const pending = pgErrorOf(
    (async () => {
      await second(b.client);
      await b.client.query("COMMIT");
    })(),
  );
  await waitUntilBlocked(b.pid);
  const firstCommit = await pgErrorOf(a.client.query("COMMIT"));
  if (firstCommit) await a.client.query("ROLLBACK").catch(() => {});
  const secondResult = await pending;
  if (secondResult) await b.client.query("ROLLBACK").catch(() => {});
  return { first: firstCommit, second: secondResult };
}
