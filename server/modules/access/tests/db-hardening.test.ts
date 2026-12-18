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
    const emp = await client.query<{ user_id: string }>(
      "select user_id from employee where is_protected",
    );
    const empId = emp.rows[0].user_id;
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
      // Staff invitations (migration 0004).
      insertInvitation: await codeOf(
        client,
        `insert into employee_invitation (employee_user_id, email, token_hash, expires_at) values ('${empId}', 'probe@example.test', '${"a".repeat(64)}', now() + interval '1 hour')`,
      ),
      consumeInvitation: await codeOf(
        client,
        `update employee_invitation set consumed_at = now() where token_hash = '${"a".repeat(64)}' and consumed_at is null`,
      ),
      selectInvitation: await codeOf(
        client,
        "select count(*) from employee_invitation",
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
      deleteInvitation: await codeOf(client, "delete from employee_invitation"),
      truncateInvitation: await codeOf(client, "truncate employee_invitation"),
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

  it("client management tables (migration 0005): normal writes allowed, deletes and sequence tampering refused", async () => {
    const { client } = await connection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      path.resolve(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);
    await client.query("BEGIN");
    await client.query(`CREATE ROLE ${runtime} NOLOGIN NOSUPERUSER NOINHERIT`);
    await client.query(grants);
    await client.query(`SET LOCAL ROLE ${runtime}`);

    const allowed = {
      insertReferenceItem: await codeOf(
        client,
        "insert into reference_item (category, label) values ('marketplace', 'Runtime Market')",
      ),
      updateReferenceItem: await codeOf(
        client,
        "update reference_item set sort_order = 5 where label = 'Runtime Market'",
      ),
      // Uses the code sequence through chronexa_next_client_code().
      insertClient: await codeOf(
        client,
        "insert into client (type, name, country_code, marketplace_id) select 'company', 'Runtime Client', 'GB', id from reference_item where label = 'Runtime Market'",
      ),
      lockClient: await codeOf(
        client,
        "select id from client where name = 'Runtime Client' for update",
      ),
      updateClient: await codeOf(
        client,
        "update client set industry = 'Probe' where name = 'Runtime Client'",
      ),
      insertContact: await codeOf(
        client,
        "insert into client_contact (client_id, name, email, is_primary) select id, 'Runtime Contact', 'runtime@example.test', true from client where name = 'Runtime Client'",
      ),
      updateContact: await codeOf(
        client,
        "update client_contact set job_title = 'Probe' where email = 'runtime@example.test'",
      ),
      updateCountry: await codeOf(
        client,
        "update country set is_active = false, version = version + 1 where code = 'GB'",
      ),
      shareCountry: await codeOf(
        client,
        "select code from country where code = 'FR' for share",
      ),
    };
    expect(allowed).toEqual(
      Object.fromEntries(Object.keys(allowed).map((k) => [k, "OK"])),
    );

    const denied = {
      deleteClient: await codeOf(client, "delete from client"),
      deleteContact: await codeOf(client, "delete from client_contact"),
      deleteCountry: await codeOf(
        client,
        "delete from country where code = 'FR'",
      ),
      deleteReferenceItem: await codeOf(client, "delete from reference_item"),
      insertCountry: await codeOf(
        client,
        "insert into country (code, name) values ('XQ', 'Probe Land')",
      ),
      truncateClient: await codeOf(client, "truncate client cascade"),
      truncateContact: await codeOf(client, "truncate client_contact"),
      truncateCountry: await codeOf(client, "truncate country cascade"),
      truncateReferenceItem: await codeOf(
        client,
        "truncate reference_item cascade",
      ),
      setvalCode: await codeOf(client, "select setval('client_code_seq', 1)"),
      alterSequence: await codeOf(
        client,
        "alter sequence client_code_seq restart",
      ),
      changeCode: await codeOf(
        client,
        "update client set code = 'CL-99999' where name = 'Runtime Client'",
      ),
    };
    expect(
      Object.entries(denied).filter(([, code]) => code !== "42501"),
    ).toEqual([]);

    await client.query("ROLLBACK");
  });

  it("project tables (migration 0007): normal writes allowed; deletes, history writes and sequence tampering refused", async () => {
    const { client } = await connection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      path.resolve(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);
    await client.query("BEGIN");
    await client.query(`CREATE ROLE ${runtime} NOLOGIN NOSUPERUSER NOINHERIT`);
    await client.query(grants);
    const emp = await client.query<{ user_id: string }>(
      "select user_id from employee where is_protected",
    );
    const owner = emp.rows[0].user_id;
    await client.query(`SET LOCAL ROLE ${runtime}`);

    const allowed = {
      insertClient: await codeOf(
        client,
        "insert into client (type, name) values ('company', 'Runtime Project Client')",
      ),
      insertZohoApp: await codeOf(
        client,
        "insert into reference_item (category, label) values ('zoho_application', 'Runtime Zoho')",
      ),
      // Uses the code sequence through chronexa_next_project_code(); the
      // status history row is written by the SECURITY DEFINER trigger.
      insertProject: await codeOf(
        client,
        `insert into project (name, client_id, owner_user_id, status_id, status_category, created_by, updated_by)
         select 'Runtime Project', c.id, '${owner}', s.id, s.category, '${owner}', '${owner}'
           from client c, project_status s where c.name = 'Runtime Project Client' and s.is_default`,
      ),
      changeStatus: await codeOf(
        client,
        `update project set status_id = s.id, status_category = s.category, updated_by = '${owner}'
           from project_status s where s.label = 'In Progress' and project.name = 'Runtime Project'`,
      ),
      readHistory: await codeOf(
        client,
        "select count(*) from project_status_change",
      ),
      assign: await codeOf(
        client,
        `insert into project_assignment (project_id, user_id) select id, '${owner}' from project where name = 'Runtime Project'`,
      ),
      removeAssignment: await codeOf(
        client,
        `update project_assignment set removed_at = now(), removed_by = '${owner}' where user_id = '${owner}'`,
      ),
      addLink: await codeOf(
        client,
        "insert into project_link (project_id, title, url) select id, 'Doc', 'https://example.test' from project where name = 'Runtime Project'",
      ),
      setPricing: await codeOf(
        client,
        "insert into project_pricing (project_id, pricing_model, currency_code, agreed_amount) select id, 'fixed', 'USD', 10 from project where name = 'Runtime Project'",
      ),
      addZoho: await codeOf(
        client,
        "insert into project_zoho_application (project_id, reference_item_id) select p.id, r.id from project p, reference_item r where p.name = 'Runtime Project' and r.label = 'Runtime Zoho'",
      ),
      removeZoho: await codeOf(client, "delete from project_zoho_application"),
      insertStatus: await codeOf(
        client,
        "insert into project_status (label, category, sort_order) values ('Runtime Status', 'open', 900)",
      ),
      updateStatus: await codeOf(
        client,
        "update project_status set color = 'teal' where label = 'Runtime Status'",
      ),
    };
    expect(allowed).toEqual(
      Object.fromEntries(Object.keys(allowed).map((k) => [k, "OK"])),
    );

    const denied = {
      deleteProject: await codeOf(client, "delete from project"),
      deleteStatus: await codeOf(client, "delete from project_status"),
      deleteAssignment: await codeOf(client, "delete from project_assignment"),
      deletePricing: await codeOf(client, "delete from project_pricing"),
      deleteLink: await codeOf(client, "delete from project_link"),
      insertHistory: await codeOf(
        client,
        "insert into project_status_change (project_id, to_status_id, to_category) select p.id, p.status_id, p.status_category from project p",
      ),
      updateHistory: await codeOf(
        client,
        "update project_status_change set changed_at = now()",
      ),
      deleteHistory: await codeOf(client, "delete from project_status_change"),
      truncateProject: await codeOf(client, "truncate project cascade"),
      setvalCode: await codeOf(client, "select setval('project_code_seq', 1)"),
      alterSequence: await codeOf(
        client,
        "alter sequence project_code_seq restart",
      ),
      changeClient: await codeOf(
        client,
        "update project set client_id = gen_random_uuid() where name = 'Runtime Project'",
      ),
    };
    expect(
      Object.entries(denied).filter(([, code]) => code !== "42501"),
    ).toEqual([]);

    await client.query("ROLLBACK");
  });

  it("task tables (migration 0009): normal writes allowed; deletes, history writes and sequence tampering refused", async () => {
    const { client } = await connection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      path.resolve(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);
    await client.query("BEGIN");
    await client.query(`CREATE ROLE ${runtime} NOLOGIN NOSUPERUSER NOINHERIT`);
    await client.query(grants);
    const emp = await client.query<{ user_id: string }>(
      "select user_id from employee where is_protected",
    );
    const owner = emp.rows[0].user_id;
    // A client and project to hang the tasks on (as the migration role).
    await client.query(
      "insert into client (type, name) values ('company', 'Runtime Task Client')",
    );
    await client.query(
      `insert into project (name, client_id, owner_user_id, status_id, status_category, created_by, updated_by)
       select 'Runtime Task Project', c.id, '${owner}', s.id, s.category, '${owner}', '${owner}'
         from client c, project_status s where c.name = 'Runtime Task Client' and s.is_default`,
    );
    await client.query(`SET LOCAL ROLE ${runtime}`);

    // The guards lock client, project, employee, project_assignment,
    // task_status and milestone rows FOR SHARE; they run as the runtime role.
    const project =
      "(select id from project where name = 'Runtime Task Project')";
    const allowed = {
      // Uses task_code_seq through chronexa_next_task_code(); the status
      // history row is written by the SECURITY DEFINER trigger.
      insertTask: await codeOf(
        client,
        `insert into task (project_id, name, status_id, status_category, owner_user_id, created_by, updated_by)
         select ${project}, 'Runtime Task', s.id, s.category, '${owner}', '${owner}', '${owner}'
           from task_status s where s.is_default`,
      ),
      insertSecondTask: await codeOf(
        client,
        `insert into task (project_id, name, status_id, status_category, owner_user_id)
         select ${project}, 'Runtime Task 2', s.id, s.category, '${owner}'
           from task_status s where s.is_default`,
      ),
      changeStatus: await codeOf(
        client,
        `update task set status_id = s.id, status_category = s.category, updated_by = '${owner}'
           from task_status s where s.label = 'In Progress' and task.name = 'Runtime Task'`,
      ),
      readHistory: await codeOf(
        client,
        "select count(*) from task_status_change",
      ),
      assign: await codeOf(
        client,
        `insert into task_assignment (task_id, project_id, user_id)
         select id, project_id, '${owner}' from task where name = 'Runtime Task'`,
      ),
      removeAssignment: await codeOf(
        client,
        `update task_assignment set removed_at = now(), removed_by = '${owner}' where user_id = '${owner}'`,
      ),
      addDependency: await codeOf(
        client,
        `insert into task_dependency (project_id, predecessor_task_id, successor_task_id)
         select a.project_id, a.id, b.id from task a, task b
          where a.name = 'Runtime Task' and b.name = 'Runtime Task 2'`,
      ),
      removeDependency: await codeOf(client, "delete from task_dependency"),
      insertMilestone: await codeOf(
        client,
        `insert into milestone (project_id, name) values (${project}, 'Runtime Milestone')`,
      ),
      updateMilestone: await codeOf(
        client,
        "update milestone set due_date = current_date where name = 'Runtime Milestone'",
      ),
      insertStatus: await codeOf(
        client,
        "insert into task_status (label, category, sort_order) values ('Runtime Task Status', 'open', 900)",
      ),
      updateStatus: await codeOf(
        client,
        "update task_status set color = 'teal' where label = 'Runtime Task Status'",
      ),
    };
    expect(allowed).toEqual(
      Object.fromEntries(Object.keys(allowed).map((k) => [k, "OK"])),
    );

    const denied = {
      deleteTask: await codeOf(client, "delete from task"),
      deleteMilestone: await codeOf(client, "delete from milestone"),
      deleteStatus: await codeOf(client, "delete from task_status"),
      deleteAssignment: await codeOf(client, "delete from task_assignment"),
      updateDependency: await codeOf(
        client,
        "update task_dependency set created_at = now()",
      ),
      insertHistory: await codeOf(
        client,
        "insert into task_status_change (task_id, project_id, to_status_id, to_category) select t.id, t.project_id, t.status_id, t.status_category from task t",
      ),
      updateHistory: await codeOf(
        client,
        "update task_status_change set changed_at = now()",
      ),
      deleteHistory: await codeOf(client, "delete from task_status_change"),
      truncateTask: await codeOf(client, "truncate task cascade"),
      truncateMilestone: await codeOf(client, "truncate milestone cascade"),
      setvalCode: await codeOf(client, "select setval('task_code_seq', 1)"),
      alterSequence: await codeOf(
        client,
        "alter sequence task_code_seq restart",
      ),
      changeProject: await codeOf(
        client,
        "update task set project_id = gen_random_uuid() where name = 'Runtime Task'",
      ),
    };
    expect(
      Object.entries(denied).filter(([, code]) => code !== "42501"),
    ).toEqual([]);

    await client.query("ROLLBACK");
  });

  it("time tables (migration 0013): normal writes allowed; deletes and truncation refused", async () => {
    const { client } = await connection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      path.resolve(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);
    await client.query("BEGIN");
    await client.query(`CREATE ROLE ${runtime} NOLOGIN NOSUPERUSER NOINHERIT`);
    await client.query(grants);
    const emp = await client.query<{ user_id: string }>(
      "select user_id from employee where is_protected",
    );
    const owner = emp.rows[0].user_id;
    await client.query(
      "insert into client (type, name) values ('company', 'Runtime Time Client')",
    );
    await client.query(
      `insert into project (name, client_id, owner_user_id, status_id, status_category, created_by, updated_by)
       select 'Runtime Time Project', c.id, '${owner}', s.id, s.category, '${owner}', '${owner}'
         from client c, project_status s where c.name = 'Runtime Time Client' and s.is_default`,
    );
    await client.query(`SET LOCAL ROLE ${runtime}`);

    // The guards lock client, project, employee, project_assignment and
    // time_entry rows; they run as the runtime role.
    const project =
      "(select id from project where name = 'Runtime Time Project')";
    const allowed = {
      insertEntry: await codeOf(
        client,
        `insert into time_entry (user_id, project_id, work_date, mode, entered_minutes, duration_minutes,
           billable_minutes, client_request_id, request_hash, created_by, updated_by)
         values ('${owner}', ${project}, current_date - 1, 'duration', 60, 60, 60, gen_random_uuid(),
           repeat('a', 64), '${owner}', '${owner}')`,
      ),
      updateEntry: await codeOf(
        client,
        "update time_entry set description = 'Runtime note', version = version + 1",
      ),
      insertSessionsEntry: await codeOf(
        client,
        `insert into time_entry (user_id, project_id, work_date, mode, sessions_minutes, duration_minutes,
           billable_minutes, client_request_id, request_hash, created_by, updated_by)
         values ('${owner}', ${project}, current_date - 2, 'sessions', 60, 60, 60, gen_random_uuid(),
           repeat('a', 64), '${owner}', '${owner}')`,
      ),
      insertSession: await codeOf(
        client,
        `insert into time_entry_session (time_entry_id, user_id, started_at, ended_at, created_by)
         select id, user_id, (work_date::timestamp at time zone 'Asia/Dhaka') + interval '9 hours',
                (work_date::timestamp at time zone 'Asia/Dhaka') + interval '10 hours', user_id
           from time_entry where mode = 'sessions'`,
      ),
      supersedeSession: await codeOf(
        client,
        `update time_entry_session set superseded_at = now(), superseded_by = '${owner}'`,
      ),
      insertBudget: await codeOf(
        client,
        `insert into time_budget (project_id, estimated_minutes, created_by, updated_by)
         values (${project}, 600, '${owner}', '${owner}')`,
      ),
      updateBudget: await codeOf(
        client,
        "update time_budget set estimated_minutes = 0, version = version + 1",
      ),
      insertSetting: await codeOf(
        client,
        `insert into project_time_setting (project_id, billable_by_default, created_by, updated_by)
         values (${project}, false, '${owner}', '${owner}')`,
      ),
      voidEntry: await codeOf(
        client,
        `update time_entry set voided_at = now(), voided_by = '${owner}', void_reason = 'Runtime',
           version = version + 1 where mode = 'duration'`,
      ),
    };
    expect(allowed).toEqual(
      Object.fromEntries(Object.keys(allowed).map((k) => [k, "OK"])),
    );

    const denied = {
      deleteEntry: await codeOf(client, "delete from time_entry"),
      deleteSession: await codeOf(client, "delete from time_entry_session"),
      deleteBudget: await codeOf(client, "delete from time_budget"),
      deleteSetting: await codeOf(client, "delete from project_time_setting"),
      truncateEntry: await codeOf(client, "truncate time_entry cascade"),
      truncateBudget: await codeOf(client, "truncate time_budget"),
      truncateSetting: await codeOf(client, "truncate project_time_setting"),
      changeEmployee: await codeOf(
        client,
        "update time_entry set user_id = gen_random_uuid(), version = version + 1 where voided_at is null",
      ),
    };
    expect(
      Object.entries(denied).filter(([, code]) => code !== "42501"),
    ).toEqual([]);

    await client.query("ROLLBACK");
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

describe("employee_invitation guard (migration 0004)", () => {
  async function seedInvitation(client: PoolClient, consumed: boolean) {
    const { rows } = await client.query<{ user_id: string }>(
      "select user_id from employee where is_protected",
    );
    const hash = randomUUID().replace(/-/g, "").padEnd(64, "0");
    await client.query(
      `insert into employee_invitation (employee_user_id, email, token_hash, expires_at, consumed_at)
       values ($1, 'guard@example.test', $2, now() + interval '1 hour', $3)`,
      [rows[0].user_id, hash, consumed ? new Date() : null],
    );
    return hash;
  }

  it("rejects re-keying, re-targeting, extending, reopening and deleting", async () => {
    const { client } = await connection();
    await client.query("BEGIN");
    const open = await seedInvitation(client, false);
    const where = `where token_hash = '${open}'`;
    const results = {
      rekey: await codeOf(
        client,
        `update employee_invitation set token_hash = '${"b".repeat(64)}' ${where}`,
      ),
      retarget: await codeOf(
        client,
        `update employee_invitation set email = 'other@example.test' ${where}`,
      ),
      extend: await codeOf(
        client,
        `update employee_invitation set expires_at = expires_at + interval '1 day' ${where}`,
      ),
      delete: await codeOf(client, `delete from employee_invitation ${where}`),
      truncate: await codeOf(client, "truncate employee_invitation"),
    };
    expect(results).toEqual({
      rekey: "42501",
      retarget: "42501",
      extend: "42501",
      delete: "42501",
      truncate: "42501",
    });
    // Closing and delivery bookkeeping are allowed.
    expect(
      await codeOf(
        client,
        `update employee_invitation set last_sent_at = now(), last_send_failed = false ${where}`,
      ),
    ).toBe("OK");
    expect(
      await codeOf(
        client,
        `update employee_invitation set consumed_at = now() ${where}`,
      ),
    ).toBe("OK");
    // Once closed, it stays closed.
    expect(
      await codeOf(
        client,
        `update employee_invitation set consumed_at = null ${where}`,
      ),
    ).toBe("42501");
    expect(
      await codeOf(
        client,
        `update employee_invitation set revoked_at = now() ${where}`,
      ),
    ).toBe("23514"); // employee_invitation_closed_once_ck
    await client.query("ROLLBACK");
  });

  it("allows only one open invitation per employee", async () => {
    const { client } = await connection();
    await client.query("BEGIN");
    await seedInvitation(client, false);
    await client.query("SAVEPOINT s");
    let code = "OK";
    try {
      await seedInvitation(client, false);
    } catch (e) {
      code = (e as { code?: string }).code ?? "UNKNOWN";
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
    expect(code).toBe("23505");
    // A closed one does not count.
    await seedInvitation(client, true);
    await client.query("ROLLBACK");
  });
});

describe("employee status rules (migration 0004)", () => {
  it("an inactive employee must have a deactivation time and only an inactive one", async () => {
    const u = await createEmployee("developer");
    const r1 = await errorOf(
      pool.query("update employee set status = 'inactive' where user_id = $1", [
        u.id,
      ]),
    );
    expect(r1?.code).toBe("23514");
    const r2 = await errorOf(
      pool.query(
        "update employee set deactivated_at = now() where user_id = $1",
        [u.id],
      ),
    );
    expect(r2?.code).toBe("23514");
    expect(
      await errorOf(
        pool.query(
          "update employee set status = 'inactive', deactivated_at = now() where user_id = $1",
          [u.id],
        ),
      ),
    ).toBeNull();
  });
});
