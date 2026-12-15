// Database protections from migration 0002 and the production runtime role.
// Everything here talks to chronexa_test directly, bypassing the services.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { writeAudit } from "@/server/core/audit/write";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
} from "@/test/fixtures";
import { waitUntilBlocked } from "@/test/locks";
import { assertConnectedToTestDatabase } from "@/test/test-database";

const PROTECTED_TABLES = [
  "audit_log",
  "employee",
  "role",
  "role_permission",
] as const;

/** Runs a statement inside a savepoint and returns the Postgres error code ("OK" if it succeeded). */
async function codeOf(client: PoolClient, statement: string): Promise<string> {
  await client.query("SAVEPOINT probe");
  try {
    await client.query(statement);
    await client.query("RELEASE SAVEPOINT probe");
    return "OK";
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT probe");
    return (e as { code?: string }).code ?? "UNKNOWN";
  }
}

async function errorOf(
  p: Promise<unknown>,
): Promise<{ code?: string; message: string } | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e as { code?: string; message: string };
  }
}

const open: PoolClient[] = [];
async function connection(): Promise<{ client: PoolClient; pid: number }> {
  const client = await pool.connect();
  open.push(client);
  await assertConnectedToTestDatabase((q) => client.query(q));
  const { rows } = await client.query<{ pid: number }>(
    "select pg_backend_pid() as pid",
  );
  return { client, pid: rows[0].pid };
}

beforeEach(async () => {
  await resetDatabase();
  const admin = await createUser("Seed Admin");
  await bootstrapProtectedAdmin(db, admin.email);
});

afterEach(async () => {
  for (const c of open.splice(0)) {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
});

describe("TRUNCATE is blocked (migration 0002)", () => {
  it.each(PROTECTED_TABLES)(
    "%s cannot be truncated, even by the table owner",
    async (table) => {
      await writeAudit(db, {
        actorUserId: null,
        actorType: "system",
        action: "t",
        entityType: "x",
      });
      const err = await errorOf(
        pool.query(`TRUNCATE TABLE "${table}" CASCADE`),
      );
      expect(err?.code).toBe("42501");
      expect(err?.message).toMatch(/cannot be truncated/);
    },
  );

  it("nothing was removed by the rejected TRUNCATE", async () => {
    await writeAudit(db, {
      actorUserId: null,
      actorType: "system",
      action: "t",
      entityType: "x",
    });
    await errorOf(pool.query(`TRUNCATE TABLE "audit_log"`));
    await errorOf(pool.query(`TRUNCATE TABLE "employee" CASCADE`));
    const { rows } = await pool.query<{ a: number; e: number }>(
      `select (select count(*)::int from audit_log) a, (select count(*)::int from employee where is_protected) e`,
    );
    expect(rows[0].a).toBeGreaterThan(0);
    expect(rows[0].e).toBe(1);
  });
});

describe("production runtime role (db/provisioning/runtime-privileges.sql)", () => {
  // The role is created inside a transaction that is always rolled back, so
  // nothing persists in the local PostgreSQL cluster.
  it("can do what the application needs and nothing that bypasses the integrity rules", async () => {
    const { client } = await connection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      path.resolve(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);

    await client.query("BEGIN");
    await client.query(`CREATE ROLE ${runtime} NOLOGIN NOSUPERUSER NOINHERIT`);
    await client.query(grants);
    const role = await client.query<{ id: string }>(
      "insert into role (key, name) values ('runtime_probe', 'Runtime probe') returning id",
    );
    const roleId = role.rows[0].id;
    await client.query(`SET LOCAL ROLE ${runtime}`);

    const allowed = {
      selectRoles: await codeOf(client, "select count(*) from role"),
      insertAudit: await codeOf(
        client,
        "insert into audit_log (actor_type, action, entity_type) values ('system','probe','x')",
      ),
      insertRole: await codeOf(
        client,
        "insert into role (key, name) values ('runtime_probe_2', 'Runtime probe 2')",
      ),
      updateRole: await codeOf(
        client,
        `update role set description = 'x' where id = '${roleId}'`,
      ),
      grantPermission: await codeOf(
        client,
        `insert into role_permission (role_id, permission_key) values ('${roleId}', 'roles.view')`,
      ),
      revokePermission: await codeOf(
        client,
        `delete from role_permission where role_id = '${roleId}'`,
      ),
      lockRoleForShare: await codeOf(
        client,
        `select id from role where id = '${roleId}' for share`,
      ),
      upsertModule: await codeOf(
        client,
        "insert into module_setting (module_key, enabled) values ('probe', true) on conflict (module_key) do update set enabled = true",
      ),
      advisoryLock: await codeOf(client, "select pg_advisory_xact_lock(1)"),
      // Better Auth rate limiting (migration 0003).
      insertRateLimit: await codeOf(
        client,
        "insert into rate_limit (key, count, last_request) values ('203.0.113.7|/sign-in/email', 1, 1)",
      ),
      updateRateLimit: await codeOf(
        client,
        "update rate_limit set count = count + 1, last_request = 2 where key = '203.0.113.7|/sign-in/email' and count < 5",
      ),
      selectRateLimit: await codeOf(client, "select count(*) from rate_limit"),
      pruneRateLimit: await codeOf(
        client,
        "delete from rate_limit where last_request < 10",
      ),
    };
    expect(allowed).toEqual(
      Object.fromEntries(Object.keys(allowed).map((k) => [k, "OK"])),
    );

    const denied = {
      updateAudit: await codeOf(client, "update audit_log set action = 'x'"),
      deleteAudit: await codeOf(client, "delete from audit_log"),
      truncateAudit: await codeOf(client, "truncate audit_log"),
      truncateEmployee: await codeOf(client, "truncate employee cascade"),
      truncateRole: await codeOf(client, "truncate role cascade"),
      truncateRolePermission: await codeOf(client, "truncate role_permission"),
      deleteRole: await codeOf(
        client,
        `delete from role where id = '${roleId}'`,
      ),
      deleteEmployee: await codeOf(client, "delete from employee"),
      disableTrigger: await codeOf(
        client,
        "alter table audit_log disable trigger audit_log_append_only",
      ),
      replicaMode: await codeOf(
        client,
        "set session_replication_role = replica",
      ),
      createTable: await codeOf(client, "create table public.probe (id int)"),
      truncateRateLimit: await codeOf(client, "truncate rate_limit"),
      alterRateLimit: await codeOf(
        client,
        "alter table rate_limit add column probe int",
      ),
      readMigrations: await codeOf(
        client,
        "select * from drizzle.__drizzle_migrations",
      ),
    };
    expect(
      Object.entries(denied).filter(([, code]) => code !== "42501"),
    ).toEqual([]);

    await client.query("ROLLBACK");
    const { rows } = await pool.query(
      "select 1 from pg_roles where rolname = $1",
      [runtime],
    );
    expect(rows).toEqual([]);
  });
});

describe("assignment racing a role change, at the database level (two connections)", () => {
  let roleId: string;
  let employeeId: string;

  beforeEach(async () => {
    roleId = (await createRoleWithGrants("race_target", [])).id;
    employeeId = (await createEmployee("developer")).id;
  });

  const assign = (c: PoolClient) =>
    c.query("update employee set role_id = $1 where user_id = $2", [
      roleId,
      employeeId,
    ]);

  it.each([
    ["deactivation", "update role set is_active = false where id = $1"],
    [
      "archive",
      "update role set is_active = false, archived_at = now() where id = $1",
    ],
  ])(
    "%s first: the assignment waits, then is rejected",
    async (_label, change) => {
      const a = await connection();
      const b = await connection();
      await a.client.query("BEGIN");
      await a.client.query(change, [roleId]);

      await b.client.query("BEGIN");
      const pending = errorOf(assign(b.client));
      await waitUntilBlocked(b.pid);
      await a.client.query("COMMIT");

      const err = await pending;
      expect(err?.code).toBe("23514");
      expect(err?.message).toMatch(/not assignable/);
      await b.client.query("ROLLBACK");
    },
  );

  it.each([
    ["deactivation", "update role set is_active = false where id = $1"],
    [
      "archive",
      "update role set is_active = false, archived_at = now() where id = $1",
    ],
  ])(
    "assignment first: the %s waits, then is rejected",
    async (_label, change) => {
      const a = await connection();
      const b = await connection();
      await b.client.query("BEGIN");
      await assign(b.client);

      await a.client.query("BEGIN");
      const pending = errorOf(a.client.query(change, [roleId]));
      await waitUntilBlocked(a.pid);
      await b.client.query("COMMIT");

      const err = await pending;
      expect(err?.code).toBe("23001");
      expect(err?.message).toMatch(/still has employees/);
      await a.client.query("ROLLBACK");
    },
  );

  afterEach(async () => {
    const { rows } = await pool.query(
      `select e.user_id from employee e join role r on r.id = e.role_id
        where not r.is_active or r.archived_at is not null`,
    );
    expect(rows).toEqual([]);
  });
});
