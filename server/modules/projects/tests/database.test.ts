// Database rules of migration 0007 (direct SQL, the last line of defence)
// and their behaviour under concurrency. Concurrency tests are
// deterministic: two dedicated connections, and the second statement is
// only allowed to continue once Postgres reports it waiting on a lock
// (waitUntilBlocked), never after a sleep.
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import type { AppError } from "@/server/core/authz/errors";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { changeProjectStatus } from "@/server/modules/projects/lifecycle-service";
import { addLink } from "@/server/modules/projects/link-service";
import { createStatus } from "@/server/modules/projects/status-service";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  openConnection,
  pgErrorOf,
  releaseConnections,
  waitUntilBlocked,
} from "@/test/locks";
import {
  FULL,
  employeeWith,
  makeClient,
  makeProject,
  makeZohoApp,
  moveTo,
  projectRow,
  statusByLabel,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let me: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  me = await employeeWith(
    [...FULL, ["projects.manage_statuses", null]],
    "DB Tester",
  );
});

afterEach(async () => {
  await releaseConnections();
});

/** A project inserted with plain SQL (as a direct database client would). */
function insertProject(c: PoolClient, clientId: string, ownerId: string) {
  return c.query(
    `insert into project (name, client_id, owner_user_id, status_id, status_category, created_by, updated_by)
     select 'Direct', $1, $2, s.id, s.category, $2, $2 from project_status s where s.is_default`,
    [clientId, ownerId],
  );
}
const archiveClientSql = (c: PoolClient, clientId: string) =>
  c.query(
    `update client set status = 'inactive', deactivated_at = coalesce(deactivated_at, now()), archived_at = now()
      where id = $1`,
    [clientId],
  );
const deactivateClientSql = (c: PoolClient, clientId: string) =>
  c.query(
    "update client set status = 'inactive', deactivated_at = now() where id = $1",
    [clientId],
  );

describe("rules for direct SQL", () => {
  it("projects are never deleted; codes, clients and identities never change", async () => {
    const { projectId } = await makeProject(me.actor);
    const other = await makeClient(me.actor);
    for (const [q, params] of [
      ["delete from project where id = $1", [projectId]],
      [
        "update project set client_id = $2 where id = $1",
        [projectId, other.clientId],
      ],
      ["update project set code = 'PRJ-99999' where id = $1", [projectId]],
      [
        "update project set created_at = now() - interval '1 day' where id = $1",
        [projectId],
      ],
    ] as const) {
      const err = await pgErrorOf(pool.query(q, [...params]));
      expect(err?.code, q).toBe("42501");
    }
    expect(
      (await pgErrorOf(pool.query("truncate project cascade")))?.code,
    ).toBeDefined();
  });

  it("new projects need an active client; archived clients' projects are read-only", async () => {
    const c = await makeClient(me.actor);
    const conn = (await openConnection()).client;
    await deactivateClientSql(conn, c.clientId);
    const err = await pgErrorOf(insertProject(conn, c.clientId, me.user.id));
    expect(err).toMatchObject({
      code: "23514",
      message: "New projects need an active client",
    });

    const { projectId, clientId } = await makeProject(me.actor);
    await moveTo(me.actor, projectId, "Completed");
    await archiveClientSql(conn, clientId);
    const upd = await pgErrorOf(
      conn.query("update project set name = 'X' where id = $1", [projectId]),
    );
    expect(upd).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived client/),
    });
  });

  it("status history is append-only and written for every status change", async () => {
    const { projectId } = await makeProject(me.actor);
    await moveTo(me.actor, projectId, "In Progress");
    const { rows } = await pool.query(
      "select count(*)::int as n from project_status_change where project_id = $1",
      [projectId],
    );
    expect(rows[0].n).toBe(2);
    expect(
      (
        await pgErrorOf(
          pool.query("update project_status_change set changed_at = now()"),
        )
      )?.code,
    ).toBe("42501");
    expect(
      (await pgErrorOf(pool.query("delete from project_status_change")))?.code,
    ).toBe("42501");
  });

  it("child records: no deletion (except Zoho associations), no moving, read-only when archived", async () => {
    const { projectId } = await makeProject(me.actor);
    const other = await makeProject(me.actor);
    const member = await employeeWith([["projects.view", "own"]], "Member");
    const { assignmentId } = await addAssignment(me.actor, {
      projectId,
      userId: member.user.id,
    });
    const { linkId } = await addLink(me.actor, {
      projectId,
      title: "Spec",
      url: "https://example.test/spec",
      visibility: "internal",
    });
    const app = await makeZohoApp(ctx.superAdmin);
    await pool.query(
      "insert into project_zoho_application (project_id, reference_item_id) values ($1, $2)",
      [projectId, app],
    );

    expect(
      (
        await pgErrorOf(
          pool.query("delete from project_assignment where id = $1", [
            assignmentId,
          ]),
        )
      )?.code,
    ).toBe("42501");
    expect(
      (
        await pgErrorOf(
          pool.query("delete from project_link where id = $1", [linkId]),
        )
      )?.code,
    ).toBe("42501");
    expect(
      (
        await pgErrorOf(
          pool.query("update project_link set project_id = $2 where id = $1", [
            linkId,
            other.projectId,
          ]),
        )
      )?.code,
    ).toBe("42501");
    // Removing a Zoho application deletes only the association row.
    await pool.query(
      "delete from project_zoho_application where project_id = $1",
      [projectId],
    );

    // Assignments: never start removed, only active employees, removal recorded once.
    const inactive = await employeeWith([["projects.view", "own"]], "Gone");
    await pool.query(
      "update employee set status = 'inactive', deactivated_at = now() where user_id = $1",
      [inactive.user.id],
    );
    expect(
      await pgErrorOf(
        pool.query(
          "insert into project_assignment (project_id, user_id) values ($1, $2)",
          [projectId, inactive.user.id],
        ),
      ),
    ).toMatchObject({
      code: "23514",
      message: "Only active employees can be assigned to projects",
    });
    expect(
      (
        await pgErrorOf(
          pool.query(
            "insert into project_assignment (project_id, user_id, removed_at) values ($1, $2, now())",
            [other.projectId, member.user.id],
          ),
        )
      )?.code,
    ).toBe("23514");
    await pool.query(
      "update project_assignment set removed_at = now(), removed_by = $2 where id = $1",
      [assignmentId, me.user.id],
    );
    expect(
      (
        await pgErrorOf(
          pool.query(
            "update project_assignment set removed_at = null where id = $1",
            [assignmentId],
          ),
        )
      )?.code,
    ).toBe("42501");

    // Archived project: children are read-only.
    await moveTo(me.actor, projectId, "Completed");
    await pool.query("update project set archived_at = now() where id = $1", [
      projectId,
    ]);
    expect(
      await pgErrorOf(
        pool.query("update project_link set title = 'Changed' where id = $1", [
          linkId,
        ]),
      ),
    ).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived project/),
    });
  });

  it("only closed projects can be archived", async () => {
    const { projectId } = await makeProject(me.actor);
    expect(
      (
        await pgErrorOf(
          pool.query("update project set archived_at = now() where id = $1", [
            projectId,
          ]),
        )
      )?.code,
    ).toBe("23514");
    expect((await projectRow(projectId)).archivedAt).toBeNull();
  });
});

describe("concurrency", () => {
  it("client archived first: a concurrent project insert waits, then is refused", async () => {
    const { clientId } = await makeClient(me.actor);
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await archiveClientSql(a.client, clientId);
    await b.client.query("BEGIN");
    const pending = pgErrorOf(insertProject(b.client, clientId, me.user.id));
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived client/),
    });
  });

  it("project inserted first: a concurrent client archive waits, then sees the open project", async () => {
    const { clientId } = await makeClient(me.actor);
    const a = await openConnection();
    const b = await openConnection();
    await b.client.query("BEGIN");
    await insertProject(b.client, clientId, me.user.id);
    await a.client.query("BEGIN");
    const pending = pgErrorOf(archiveClientSql(a.client, clientId));
    await waitUntilBlocked(a.pid);
    await b.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "A client with open projects cannot be archived",
    });
  });

  it("client deactivated first: a concurrent project insert waits, then is refused", async () => {
    const { clientId } = await makeClient(me.actor);
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await deactivateClientSql(a.client, clientId);
    await b.client.query("BEGIN");
    const pending = pgErrorOf(insertProject(b.client, clientId, me.user.id));
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "New projects need an active client",
    });
  });

  it("reopening vs client archive, in both orders", async () => {
    const one = await makeProject(me.actor);
    await moveTo(me.actor, one.projectId, "Cancelled");
    const open = await statusByLabel("In Progress");
    const reopen = (c: PoolClient, id: string) =>
      c.query(
        `update project set status_id = $1, status_category = 'open', cancelled_at = null, cancelled_by = null,
           cancellation_reason = null, updated_by = owner_user_id where id = $2`,
        [open.id, id],
      );

    // Archive first: the reopen waits, then finds the client archived.
    let a = await openConnection();
    let b = await openConnection();
    await a.client.query("BEGIN");
    await archiveClientSql(a.client, one.clientId);
    await b.client.query("BEGIN");
    const p1 = pgErrorOf(reopen(b.client, one.projectId));
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await p1).toMatchObject({ code: "42501" });
    await releaseConnections();

    // Reopen first: the archive waits, then finds an open project.
    const two = await makeProject(me.actor);
    await moveTo(me.actor, two.projectId, "Cancelled");
    a = await openConnection();
    b = await openConnection();
    await b.client.query("BEGIN");
    await reopen(b.client, two.projectId);
    await a.client.query("BEGIN");
    const p2 = pgErrorOf(archiveClientSql(a.client, two.clientId));
    await waitUntilBlocked(a.pid);
    await b.client.query("COMMIT");
    expect(await p2).toMatchObject({
      code: "23514",
      message: "A client with open projects cannot be archived",
    });
  });

  it("status deactivated first: choosing it concurrently waits, then is refused", async () => {
    const { statusId } = await createStatus(me.actor, {
      label: "Design",
      category: "open",
    });
    const { projectId } = await makeProject(me.actor);
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await a.client.query(
      "update project_status set is_active = false where id = $1",
      [statusId],
    );
    await b.client.query("BEGIN");
    const pending = pgErrorOf(
      b.client.query(
        "update project set status_id = $1, updated_by = owner_user_id where id = $2",
        [statusId, projectId],
      ),
    );
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "An inactive project status cannot be chosen",
    });
  });

  it("status chosen first: a concurrent deactivation waits, then succeeds and the project keeps it", async () => {
    const { statusId } = await createStatus(me.actor, {
      label: "Build",
      category: "open",
    });
    const { projectId } = await makeProject(me.actor);
    const a = await openConnection();
    const b = await openConnection();
    await b.client.query("BEGIN");
    await b.client.query(
      "update project set status_id = $1, updated_by = owner_user_id where id = $2",
      [statusId, projectId],
    );
    await a.client.query("BEGIN");
    const pending = pgErrorOf(
      a.client.query(
        "update project_status set is_active = false where id = $1",
        [statusId],
      ),
    );
    await waitUntilBlocked(a.pid);
    await b.client.query("COMMIT");
    expect(await pending).toBeNull();
    await a.client.query("COMMIT");
    expect((await projectRow(projectId)).statusId).toBe(statusId);
  });

  it("two concurrent deactivations cannot leave a category without an active status", async () => {
    const hold = await statusByLabel("On Hold");
    const { statusId: paused } = await createStatus(me.actor, {
      label: "Paused",
      category: "on_hold",
    });
    const a = await openConnection();
    const b = await openConnection();
    for (const c of [a, b]) {
      await c.client.query("BEGIN");
      // Run the deferred set check at the end of each statement.
      await c.client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }
    await a.client.query(
      "update project_status set is_active = false where id = $1",
      [hold.id],
    );
    const pending = pgErrorOf(
      b.client.query(
        "update project_status set is_active = false where id = $1",
        [paused],
      ),
    );
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "Every status category needs at least one active status",
    });
  });

  it("status changes are refused in REPEATABLE READ (they cannot be made safe there)", async () => {
    const { client } = await openConnection();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const err = await pgErrorOf(
      client.query(
        "update project_status set color = 'teal' where label = 'In Progress'",
      ),
    );
    expect(err?.code).toBe("0A000");
  });

  it("employee deactivated first: a concurrent assignment waits, then is refused", async () => {
    const { projectId } = await makeProject(me.actor);
    const member = await employeeWith([["projects.view", "own"]], "Leaving");
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await a.client.query(
      "update employee set status = 'inactive', deactivated_at = now() where user_id = $1",
      [member.user.id],
    );
    await b.client.query("BEGIN");
    const pending = pgErrorOf(
      b.client.query(
        "insert into project_assignment (project_id, user_id) values ($1, $2)",
        [projectId, member.user.id],
      ),
    );
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "Only active employees can be assigned to projects",
    });
  });

  it("project archived first: a concurrent child change waits, then is refused", async () => {
    const { projectId } = await makeProject(me.actor);
    await moveTo(me.actor, projectId, "Completed");
    const a = await openConnection();
    const b = await openConnection();
    await a.client.query("BEGIN");
    await a.client.query(
      "update project set archived_at = now() where id = $1",
      [projectId],
    );
    await b.client.query("BEGIN");
    const pending = pgErrorOf(
      b.client.query(
        "insert into project_link (project_id, title, url) values ($1, 'Late', 'https://example.test')",
        [projectId],
      ),
    );
    await waitUntilBlocked(b.pid);
    await a.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "42501",
      message: expect.stringMatching(/archived project/),
    });
  });

  it("two employees assigning each other at the same time do not deadlock", async () => {
    const grants = [...FULL];
    const alice = await employeeWith(grants, "Alice");
    const bob = await employeeWith(grants, "Bob");
    const pa = await makeProject(alice.actor);
    const pb = await makeProject(bob.actor);
    // Every interleaving takes only shared locks on the other employee, so
    // both must succeed whatever the order.
    for (let i = 0; i < 5; i += 1) {
      const results = await Promise.allSettled([
        addAssignment(alice.actor, {
          projectId: pa.projectId,
          userId: bob.user.id,
        }),
        addAssignment(bob.actor, {
          projectId: pb.projectId,
          userId: alice.user.id,
        }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      await pool.query(
        "update project_assignment set removed_at = now() where removed_at is null",
      );
    }
  });

  it("concurrent status changes with the same version: exactly one wins", async () => {
    const { projectId } = await makeProject(me.actor);
    const prog = await statusByLabel("In Progress");
    const review = await statusByLabel("Under Review");
    const results = await Promise.allSettled([
      changeProjectStatus(me.actor, {
        projectId,
        expectedVersion: 1,
        statusId: prog.id,
      }),
      changeProjectStatus(me.actor, {
        projectId,
        expectedVersion: 1,
        statusId: review.id,
      }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(ok).toHaveLength(1);
    expect((failed[0].reason as AppError).code).toBe("CONFLICT");
    expect((await projectRow(projectId)).version).toBe(2);
  });
});
