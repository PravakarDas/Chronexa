// Database rules of migration 0016 (client portal foundation), as direct SQL:
// the last line of defence below the portal services of later phases.
// Synthetic data only; "hashes" are made-up hex strings.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import {
  archiveClient as archiveClientService,
  deactivateClient as deactivateClientService,
  restoreClient as restoreClientService,
} from "@/server/modules/clients/client-service";
import {
  archiveProject,
  cancelProject,
  completeProject,
  completeTask,
  insertMilestone,
  insertProject,
  insertTask,
  makeWorld,
  restoreProject,
  setMilestoneStatus,
} from "@/server/modules/tasks/tests/helpers";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createUser } from "@/test/fixtures";
import {
  openConnection,
  pgErrorOf,
  releaseConnections,
  waitUntilBlocked,
} from "@/test/locks";

let boss: string;
let clientId: string;
let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  ({ boss, clientId } = await makeWorld());
});

afterEach(releaseConnections);

/** Runs a statement; the result rows, or the database error. */
const q = (text: string, params: unknown[] = []) => pool.query(text, params);
const refused = async (
  code: string,
  message: RegExp,
  text: string,
  params: unknown[] = [],
) => {
  const e = await pgErrorOf(q(text, params));
  expect({ code: e?.code, message: e?.message }, text).toEqual({
    code,
    message: expect.stringMatching(message),
  });
};
const one = async <T>(text: string, params: unknown[] = []): Promise<T> =>
  (await q(text, params)).rows[0] as T;

const hash = () =>
  (randomUUID() + randomUUID()).replace(/-/g, "").toLowerCase();
const identity = async (email = `portal-${randomUUID()}@example.test`) =>
  (
    await one<{ id: string }>(
      "insert into portal_identity (email) values ($1) returning id",
      [email],
    )
  ).id;
const grant = async (identityId: string, client = clientId) =>
  (
    await one<{ id: string }>(
      "insert into portal_access (identity_id, client_id, granted_by) values ($1, $2, $3) returning id",
      [identityId, client, boss],
    )
  ).id;
const newClient = async () =>
  (
    await one<{ id: string }>(
      "insert into client (type, name) values ('company', 'Second Client') returning id",
    )
  ).id;
/** A login token or session created `age` minutes ago, valid for `life`. */
const secret = (table: string, identityId: string, age = 0, life = 60) =>
  one<{ id: string }>(
    `insert into ${table} (identity_id, token_hash, created_at, expires_at)
     values ($1, $2, now() - make_interval(mins => $3), now() + make_interval(mins => $4 - $3))
     returning id`,
    [identityId, hash(), age, life],
  );

const ARCHIVE_CLIENT =
  "update client set status = 'inactive', deactivated_at = now(), archived_at = now(), version = version + 1 where id = $1";
const RESTORE_CLIENT =
  "update client set archived_at = null, archived_by = null, version = version + 1 where id = $1";

describe("portal_identity", () => {
  it("has a unique, normalised email that never changes", async () => {
    const id = await identity("person@example.test");
    await refused(
      "23505",
      /portal_identity_email_unique/,
      "insert into portal_identity (email) values ('person@example.test')",
    );
    for (const bad of ["Person@example.test", " a@example.test", "no-at", ""]) {
      await refused(
        "23514",
        /portal_identity_email_normalised_ck/,
        "insert into portal_identity (email) values ($1)",
        [bad],
      );
    }
    await refused(
      "42501",
      /email cannot be changed/,
      "update portal_identity set email = 'other@example.test' where id = $1",
      [id],
    );
    await q(
      "update portal_identity set email_verified_at = now(), last_login_at = now() where id = $1",
      [id],
    );
  });

  it("is independent of a staff account with the same email, and never deleted", async () => {
    const staff = await createUser();
    const id = await identity(staff.email);
    await refused(
      "42501",
      /cannot be deleted/,
      "delete from portal_identity where id = $1",
      [id],
    );
    await refused("42501", /truncated/, "truncate portal_identity cascade");
    const { rows } = await q(
      `select confrelid::regclass::text as target, confdeltype as rule, conrelid::regclass::text as source
         from pg_constraint where contype = 'f' and conrelid::regclass::text like 'portal\\_%'
        order by 3, 1`,
    );
    // r = RESTRICT, n = SET NULL; nothing cascades or points at employees.
    expect(rows).toEqual([
      { source: "portal_access", target: "client", rule: "r" },
      { source: "portal_access", target: "client_contact", rule: "r" },
      { source: "portal_access", target: "portal_identity", rule: "r" },
      { source: "portal_access", target: '"user"', rule: "n" },
      { source: "portal_login_token", target: "portal_identity", rule: "r" },
      { source: "portal_session", target: "portal_identity", rule: "r" },
    ]);
  });
});

describe("portal_access", () => {
  it("is unique per identity and client; one identity may reach several clients", async () => {
    const i = await identity();
    await grant(i);
    await grant(i, await newClient());
    await refused(
      "23505",
      /portal_access_identity_client_uq/,
      "insert into portal_access (identity_id, client_id) values ($1, $2)",
      [i, clientId],
    );
  });

  it("links only a contact of the same client", async () => {
    const other = await newClient();
    const contact = await one<{ id: string }>(
      "insert into client_contact (client_id, name, email, is_primary) values ($1, 'Contact', 'contact@example.test', true) returning id",
      [other],
    );
    const i = await identity();
    const insert =
      "insert into portal_access (identity_id, client_id, client_contact_id) values ($1, $2, $3)";
    await refused("23503", /portal_access_contact_fk/, insert, [
      i,
      clientId,
      contact.id,
    ]);
    await q(insert, [i, other, contact.id]);
  });

  it("keeps status, times, email status and version consistent", async () => {
    const id = await grant(await identity());
    const set = (sql: string): [string, string[]] => [
      `update portal_access set ${sql} where id = $1`,
      [id],
    ];
    await refused("23514", /status_times_ck/, ...set("status = 'inactive'"));
    await refused("23514", /status_times_ck/, ...set("status = 'removed'"));
    await refused("23514", /status_times_ck/, ...set("removed_at = now()"));
    await refused("23514", /status_times_ck/, ...set("deactivated_at = now()"));
    await refused(
      "23514",
      /email_sent_ck/,
      ...set("activation_email_status = 'sent'"),
    );
    await refused("23514", /version_ck/, ...set("version = 0"));
    await refused("22P02", /invalid input value/, ...set("status = 'open'"));
    await q(
      ...set(
        "activation_email_status = 'sent', activation_email_sent_at = now()",
      ),
    );
  });

  it("active, inactive and back; a removed record can only be granted again", async () => {
    const id = await grant(await identity());
    const set = (sql: string) =>
      q(
        `update portal_access set ${sql}, version = version + 1 where id = $1`,
        [id],
      );
    await set("status = 'inactive', deactivated_at = now()");
    await set("status = 'active', deactivated_at = null");
    await set("status = 'inactive', deactivated_at = now()");
    await set("status = 'removed', removed_at = now()");
    for (const sql of [
      "status = 'inactive', removed_at = null",
      "granted_at = now()",
    ]) {
      const e = await pgErrorOf(set(sql));
      expect(e?.message).toMatch(/only be granted again/);
    }
    await set(
      "status = 'active', deactivated_at = null, removed_at = null, granted_at = now()",
    );
    expect(
      await one("select status, version from portal_access where id = $1", [
        id,
      ]),
    ).toEqual({ status: "active", version: 6 });
  });

  it("is never moved, deleted or truncated", async () => {
    const id = await grant(await identity());
    await refused(
      "42501",
      /cannot be moved/,
      "update portal_access set identity_id = $2 where id = $1",
      [id, await identity()],
    );
    await refused(
      "42501",
      /cannot be moved/,
      "update portal_access set client_id = $2 where id = $1",
      [id, await newClient()],
    );
    await refused("42501", /deleted/, "delete from portal_access");
    await refused("42501", /truncated/, "truncate portal_access");
  });

  it("an archived client's access can only be deactivated or removed, and keeps its history", async () => {
    const a = await grant(await identity());
    const b = await grant(await identity());
    const unlinked = await identity();
    await q(ARCHIVE_CLIENT, [clientId]);
    const closed = /can only be deactivated or removed/;
    await refused(
      "42501",
      closed,
      "insert into portal_access (identity_id, client_id) values ($1, $2)",
      [unlinked, clientId],
    );
    await refused(
      "42501",
      closed,
      "update portal_access set activation_email_status = 'failed' where id = $1",
      [a],
    );
    await refused(
      "42501",
      closed,
      "update portal_access set status = 'inactive', deactivated_at = now(), granted_at = now() where id = $1",
      [a],
    );
    const step = (id: string, sql: string) =>
      q(
        `update portal_access set ${sql}, version = version + 1 where id = $1`,
        [id],
      );
    await step(a, "status = 'inactive', deactivated_at = now()");
    const back = await pgErrorOf(
      step(a, "status = 'active', deactivated_at = null"),
    );
    expect(back?.message).toMatch(closed);
    await step(a, "status = 'removed', removed_at = now()");
    const { rows } = await q("select id, status from portal_access");
    expect(new Map(rows.map((r) => [r.id, r.status]))).toEqual(
      new Map([
        [a, "removed"],
        [b, "active"],
      ]),
    );
  });

  it("outlives the staff account that granted it, also when removed and archived", async () => {
    const staff = await createUser();
    const { id } = await one<{ id: string }>(
      `insert into portal_access (identity_id, client_id, granted_by, status, removed_at)
       values ($1, $2, $3, 'removed', now()) returning id`,
      [await identity(), clientId, staff.id],
    );
    await q(ARCHIVE_CLIENT, [clientId]);
    await q('delete from "user" where id = $1', [staff.id]);
    expect(
      await one("select granted_by from portal_access where id = $1", [id]),
    ).toEqual({ granted_by: null });
  });

  it("archiving waits for a concurrent grant of the same client", async () => {
    const i = await identity();
    const granting = await openConnection();
    const archiving = await openConnection();
    await granting.client.query("begin");
    await granting.client.query(
      "insert into portal_access (identity_id, client_id) values ($1, $2)",
      [i, clientId],
    );
    const archive = archiving.client.query(ARCHIVE_CLIENT, [clientId]);
    await waitUntilBlocked(archiving.pid);
    await granting.client.query("commit");
    await archive;
    expect(
      await one(
        "select archived_at is not null as archived from client where id = $1",
        [clientId],
      ),
    ).toEqual({ archived: true });
  });
});

describe.each(["portal_login_token", "portal_session"])("%s", (table) => {
  it("stores only a unique SHA-256 hash and lasts at most 60 minutes", async () => {
    const i = await identity();
    const insert = `insert into ${table} (identity_id, token_hash, expires_at) values ($1, $2, now() + $3::interval)`;
    const h = hash();
    await refused("23514", /hash_format_ck/, insert, [
      i,
      "raw-token",
      "1 hour",
    ]);
    for (const life of ["60 minutes 1 second", "0 minutes", "-1 minute"]) {
      await refused("23514", /expiry_ck/, insert, [i, hash(), life]);
    }
    await q(insert, [i, h, "60 minutes"]);
    await refused("23505", /token_hash_unique/, insert, [
      await identity(),
      h,
      "1 hour",
    ]);
  });

  it("is never re-keyed, re-targeted, extended or reopened", async () => {
    const { id } = await secret(table, await identity(), 10, 30);
    const other = await identity();
    for (const [sql, value] of [
      ["token_hash = $2", hash()],
      ["identity_id = $2", other],
      ["expires_at = expires_at + $2::interval", "1 minute"],
      ["created_at = created_at + $2::interval", "1 minute"],
    ]) {
      await refused(
        "42501",
        /cannot be changed or extended/,
        `update ${table} set ${sql} where id = $1`,
        [id, value],
      );
    }
    await q(`update ${table} set revoked_at = now() where id = $1`, [id]);
    for (const v of ["null", "now() + interval '1 second'"]) {
      await refused(
        "42501",
        /cannot be reopened/,
        `update ${table} set revoked_at = ${v} where id = $1`,
        [id],
      );
    }
    // Pruning is allowed.
    await q(`delete from ${table} where id = $1`, [id]);
  });
});

describe("portal_login_token", () => {
  it("allows one open token per identity; a closed one makes room", async () => {
    const i = await identity();
    const first = await secret("portal_login_token", i);
    expect((await pgErrorOf(secret("portal_login_token", i)))?.message).toMatch(
      /portal_login_token_open_uq/,
    );
    await secret("portal_login_token", await identity());
    await q("update portal_login_token set revoked_at = now() where id = $1", [
      first.id,
    ]);
    const second = await secret("portal_login_token", i);
    await q("update portal_login_token set consumed_at = now() where id = $1", [
      second.id,
    ]);
    await secret("portal_login_token", i);
  });

  it("is consumed once, only while unexpired and not revoked", async () => {
    const consume =
      "update portal_login_token set consumed_at = clock_timestamp() where id = $1";
    const used = await secret("portal_login_token", await identity());
    await q(consume, [used.id]);
    await refused("42501", /cannot be reopened/, consume, [used.id]);
    const expired = await secret(
      "portal_login_token",
      await identity(),
      60,
      30,
    );
    await refused("23514", /consumed_ck/, consume, [expired.id]);
    const revoked = await secret("portal_login_token", await identity());
    await q("update portal_login_token set revoked_at = now() where id = $1", [
      revoked.id,
    ]);
    await refused("23514", /consumed_ck/, consume, [revoked.id]);
  });
});

describe("portal_rate_limit", () => {
  it("holds positive counters for a window, never a plain email address", async () => {
    const insert =
      "insert into portal_rate_limit (key, count, window_started_at, expires_at) values ($1, $2, now(), now() + $3::interval)";
    await q(insert, ["link:ip:203.0.113.7", 1, "1 hour"]);
    await q(insert, ["verify:ip:203.0.113.7", 1, "15 minutes"]);
    await refused("23505", /portal_rate_limit_pkey/, insert, [
      "link:ip:203.0.113.7",
      1,
      "1 hour",
    ]);
    await refused("23514", /count_ck/, insert, ["a", 0, "1 hour"]);
    await refused("23514", /window_ck/, insert, ["a", 1, "0 minutes"]);
    for (const key of ["link:email:a@example.test", " "]) {
      await refused("23514", /key_ck/, insert, [key, 1, "1 hour"]);
    }
  });
});

describe("client.portal_enabled", () => {
  const enabled = async () =>
    (
      await one<{ portal_enabled: boolean }>(
        "select portal_enabled from client where id = $1",
        [clientId],
      )
    ).portal_enabled;

  it("is off by default; the archive service switches it off and restore leaves it off", async () => {
    expect(await enabled()).toBe(false);
    await q("update client set portal_enabled = true where id = $1", [
      clientId,
    ]);
    const version = async () =>
      (
        await one<{ version: number }>(
          "select version from client where id = $1",
          [clientId],
        )
      ).version;
    // Deactivating does not touch the portal (approved decision 21).
    await deactivateClientService(ctx.superAdmin, {
      clientId,
      expectedVersion: await version(),
    });
    expect(await enabled()).toBe(true);
    await archiveClientService(ctx.superAdmin, {
      clientId,
      expectedVersion: await version(),
    });
    expect(await enabled()).toBe(false);
    await restoreClientService(ctx.superAdmin, {
      clientId,
      expectedVersion: await version(),
    });
    expect(await enabled()).toBe(false);
  });

  it("cannot be enabled while archived, by the archive or by the restore", async () => {
    await q(ARCHIVE_CLIENT.replace("set ", "set portal_enabled = true, "), [
      clientId,
    ]);
    expect(await enabled()).toBe(false);
    await refused(
      "42501",
      /archived client is read-only/,
      "update client set portal_enabled = true where id = $1",
      [clientId],
    );
    await refused(
      "42501",
      /restore cannot enable the client portal/,
      RESTORE_CLIENT.replace("set ", "set portal_enabled = true, "),
      [clientId],
    );
    await refused(
      "23514",
      /client_portal_archived_ck/,
      "insert into client (type, name, status, deactivated_at, archived_at, portal_enabled) values ('company', 'X', 'inactive', now(), now(), true)",
    );
    await q(RESTORE_CLIENT, [clientId]);
    await q("update client set portal_enabled = true where id = $1", [
      clientId,
    ]);
  });
});

const visibility = (
  table: "project" | "task" | "milestone",
  to: "internal" | "client_visible",
  extra = "",
) =>
  `update ${table} set visibility = '${to}', version = version + 1, updated_by = '${boss}', updated_at = now()${extra} where id = $1`;

describe("project.visibility", () => {
  let projectId: string;
  beforeEach(async () => {
    projectId = await insertProject(pool, clientId, boss);
  });
  const row = () =>
    one<{ visibility: string; version: number; updated_by: string }>(
      "select visibility, version, updated_by from project where id = $1",
      [projectId],
    );

  it("is internal by default and changes freely in open and closed projects", async () => {
    expect((await row()).visibility).toBe("internal");
    await q(visibility("project", "client_visible"), [projectId]);
    await completeProject(pool, projectId);
    await q(visibility("project", "internal"), [projectId]);
    await q(visibility("project", "client_visible"), [projectId]);
    expect((await row()).visibility).toBe("client_visible");
  });

  it("an archived project can be hidden, once, and never published", async () => {
    await q(visibility("project", "client_visible"), [projectId]);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    const before = await row();
    await q(visibility("project", "internal"), [projectId]);
    expect(await row()).toEqual({
      visibility: "internal",
      version: before.version + 1,
      updated_by: boss,
    });
    for (const to of ["client_visible", "internal"] as const) {
      await refused(
        "42501",
        /archived project is read-only/,
        visibility("project", to),
        [projectId],
      );
    }
  });

  it("hiding an archived project changes nothing else", async () => {
    await q(visibility("project", "client_visible"), [projectId]);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    for (const extra of [
      "name = 'X'",
      "description = 'X'",
      "client_notes = 'X'",
      "internal_notes = 'X'",
      "priority = 'urgent'",
      "deadline = '2030-01-01'",
      "planned_start_date = '2020-01-01'",
      "actual_completion_date = '2020-01-01'",
      "completed_at = now() + interval '1 hour'",
      "archived_at = now() + interval '1 hour'",
      "archived_by = null",
      "created_by = null",
    ]) {
      await refused(
        "42501",
        /archived project is read-only/,
        visibility("project", "internal", `, ${extra}`),
        [projectId],
      );
    }
    await refused(
      "42501",
      /identities cannot be changed/,
      visibility("project", "internal", ", code = 'PRJ-99999'"),
      [projectId],
    );
    for (const version of ["version", "version + 2"]) {
      await refused(
        "42501",
        /archived project is read-only/,
        `update project set visibility = 'internal', version = ${version} where id = $1`,
        [projectId],
      );
    }
    expect((await row()).visibility).toBe("client_visible");
  });

  it("every other column of project is covered by the exception", async () => {
    // Fails when a column is added that the comparison would let through.
    const { rows } = await q(
      `select key from project p, jsonb_object_keys(to_jsonb(p)) as key
        where p.id = $1 and not (to_jsonb(p) - array['visibility','version','updated_by','updated_at']) ? key
        order by key`,
      [projectId],
    );
    expect(rows.map((r) => r.key)).toEqual([
      "updated_at",
      "updated_by",
      "version",
      "visibility",
    ]);
  });

  it("a restore cannot change it, and an archived client's projects stay read-only", async () => {
    await q(visibility("project", "client_visible"), [projectId]);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    await refused(
      "42501",
      /restore can only clear the archive/,
      "update project set archived_at = null, archived_by = null, version = version + 1, visibility = 'internal' where id = $1",
      [projectId],
    );
    await q(ARCHIVE_CLIENT, [clientId]);
    await refused(
      "42501",
      /Projects of an archived client are read-only/,
      visibility("project", "internal"),
      [projectId],
    );
  });
});

describe.each(["task", "milestone"] as const)(
  "%s visibility in closed projects",
  (table) => {
    let projectId: string;
    let id: string;
    beforeEach(async () => {
      projectId = await insertProject(pool, clientId, boss);
      if (table === "task") {
        id = await insertTask(pool, projectId, boss);
        await completeTask(pool, id);
      } else {
        id = await insertMilestone(pool, projectId);
        await setMilestoneStatus(pool, id, "completed");
      }
    });

    it.each([
      ["completed", completeProject],
      ["cancelled", cancelProject],
    ])(
      "changes in both directions in a %s project, and nothing else does",
      async (_name, close) => {
        await close(pool, projectId);
        const before = await one<{ version: number }>(
          `select version from ${table} where id = $1`,
          [id],
        );
        await q(visibility(table, "client_visible"), [id]);
        await q(visibility(table, "internal"), [id]);
        expect(
          await one(`select visibility, version from ${table} where id = $1`, [
            id,
          ]),
        ).toEqual({ visibility: "internal", version: before.version + 2 });

        const common = [
          "name = 'X'",
          "description = 'X'",
          "due_date = '2030-01-01'",
          "sort_order = 5",
          "completed_at = now() + interval '1 hour'",
          "created_by = null, completed_by = null, sort_order = 1",
        ];
        const own =
          table === "task"
            ? [
                "start_date = '2020-01-01'",
                "priority = 'urgent'",
                `owner_user_id = '${ctx.users.developer.id}'`,
                "status_id = (select id from task_status where label = 'To Do'), status_category = 'open', completed_at = null",
              ]
            : ["status = 'open', completed_at = null"];
        const closed = /completed or cancelled project are read-only/;
        for (const extra of [...common, ...own]) {
          await refused(
            "42501",
            closed,
            visibility(table, "client_visible", `, ${extra}`),
            [id],
          );
        }
        // No visibility change, or a wrong version: the usual refusal.
        await refused("42501", closed, visibility(table, "internal"), [id]);
        await refused(
          "42501",
          closed,
          `update ${table} set visibility = 'client_visible' where id = $1`,
          [id],
        );
      },
    );

    it("stays read-only in an archived project and under an archived client", async () => {
      await completeProject(pool, projectId);
      await q(visibility(table, "client_visible"), [id]);
      await archiveProject(pool, projectId);
      await refused(
        "42501",
        /of an archived project are read-only/,
        visibility(table, "internal"),
        [id],
      );
      await restoreProject(pool, projectId);
      await q(ARCHIVE_CLIENT, [clientId]);
      await refused(
        "42501",
        /of an archived client are read-only/,
        visibility(table, "internal"),
        [id],
      );
    });

    it("keeps working as before in an open project", async () => {
      await q(visibility(table, "client_visible", ", name = 'Renamed'"), [id]);
    });
  },
);

describe("runtime role", () => {
  const FULL = ["DELETE", "INSERT", "SELECT", "UPDATE"];
  const EXPECTED: Record<string, string[]> = {
    portal_access: ["INSERT", "SELECT", "UPDATE"],
    portal_identity: ["INSERT", "SELECT", "UPDATE"],
    portal_login_token: FULL,
    portal_rate_limit: FULL,
    portal_session: FULL,
  };

  // Created in a transaction that is always rolled back.
  it("has exactly the planned privileges, owns nothing and cannot change the schema", async () => {
    const { client: c } = await openConnection();
    const runtime = `chronexa_app_t${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const grants = readFileSync(
      join(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    ).replace(/\bchronexa_app\b/g, runtime);
    await c.query("begin");
    await c.query(`create role ${runtime} nologin nosuperuser noinherit`);
    await c.query(grants);
    const { rows } = await c.query(
      `select table_name as t, array_agg(privilege_type::text order by privilege_type::text) as p
         from information_schema.role_table_grants
        where grantee = $1 and table_name like 'portal\\_%' group by 1`,
      [runtime],
    );
    expect(Object.fromEntries(rows.map((r) => [r.t, r.p]))).toEqual(EXPECTED);
    const owned = await c.query(
      "select 1 from pg_class where pg_get_userbyid(relowner) = $1",
      [runtime],
    );
    expect(owned.rows).toEqual([]);

    await c.query(`set local role ${runtime}`);
    const codeOf = async (sql: string) => {
      await c.query("savepoint probe");
      const e = await pgErrorOf(c.query(sql));
      await c.query(`${e ? "rollback to" : "release"} savepoint probe`);
      return e?.code ?? "OK";
    };
    // The guards run with the role's own privileges.
    for (const sql of [
      "insert into portal_identity (email) values ('runtime@example.test')",
      `insert into portal_access (identity_id, client_id) select id, '${clientId}' from portal_identity`,
      "update portal_access set status = 'removed', removed_at = now()",
      `insert into portal_login_token (identity_id, token_hash, expires_at) select id, '${hash()}', now() + interval '1 hour' from portal_identity`,
      "update portal_login_token set consumed_at = now()",
      "delete from portal_login_token",
      `insert into portal_session (identity_id, token_hash, expires_at) select id, '${hash()}', now() + interval '1 hour' from portal_identity`,
      "delete from portal_session",
      "insert into portal_rate_limit (key, count, window_started_at, expires_at) values ('probe', 1, now(), now() + interval '1 hour') on conflict (key) do update set count = portal_rate_limit.count + 1",
      "delete from portal_rate_limit",
    ]) {
      expect(await codeOf(sql), sql).toBe("OK");
    }
    for (const sql of [
      "delete from portal_identity",
      "delete from portal_access",
      ...Object.keys(EXPECTED).map((t) => `truncate ${t} cascade`),
      ...Object.keys(EXPECTED).map((t) => `drop table ${t} cascade`),
      "alter table portal_session add column probe int",
      "alter table portal_session disable trigger portal_session_guard",
      "create or replace function chronexa_portal_secret_guard() returns trigger language plpgsql as $$ begin return new; end; $$",
    ]) {
      expect(await codeOf(sql), sql).toBe("42501");
    }
  });
});
