// Migration 0006: the deferred "exactly one primary contact" check takes a
// per-client advisory lock and then counts with a fresh snapshot, so two
// transactions that change different contact rows of one client cannot both
// pass on stale data.
//
// The race used below touches no common row and no unique index:
//   T2 deactivates the only (primary) contact  → no active contacts: valid
//   T1 adds an active non-primary contact      → sees the old primary: valid
// Committed together they would leave an active contact without a primary.
//
// Deterministic: SET CONSTRAINTS ALL IMMEDIATE makes the check run at the
// end of each statement, and the second transaction continues only once
// Postgres reports it waiting on the advisory lock (waitUntilBlocked).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addContact } from "@/server/modules/clients/contact-service";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  openConnection,
  pgErrorOf,
  releaseConnections,
  waitUntilBlocked,
} from "@/test/locks";
import { makeClient } from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

afterEach(async () => {
  await releaseConnections();
});

async function clientWithOnePrimary() {
  const { clientId } = await makeClient(ctx.superAdmin);
  const c = await addContact(ctx.superAdmin, {
    clientId,
    name: "Only Contact",
    email: "only@example.test",
  });
  expect(c.isPrimary).toBe(true);
  return { clientId, contactId: c.contactId };
}

const DEACTIVATE =
  "update client_contact set status = 'inactive', deactivated_at = now(), is_primary = false where id = $1";
const INSERT_ACTIVE =
  "insert into client_contact (client_id, name, email, is_primary) values ($1, 'Late Contact', 'late@example.test', false)";

async function invariantHolds(clientId: string) {
  const { rows } = await pool.query<{ active: number; primary: number }>(
    `select count(*) filter (where status = 'active')::int as active,
            count(*) filter (where is_primary)::int as primary
       from client_contact where client_id = $1`,
    [clientId],
  );
  const { active, primary } = rows[0];
  return active === 0 || primary === 1;
}

describe("primary contact check under concurrency (migration 0006)", () => {
  it("READ COMMITTED: the second transaction waits for the lock, sees the commit and is refused", async () => {
    const { clientId, contactId } = await clientWithOnePrimary();
    const t2 = await openConnection();
    const t1 = await openConnection();
    for (const t of [t1, t2]) {
      await t.client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await t.client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }
    await t2.client.query(DEACTIVATE, [contactId]);
    const pending = pgErrorOf(t1.client.query(INSERT_ACTIVE, [clientId]));
    await waitUntilBlocked(t1.pid);
    await t2.client.query("COMMIT");
    expect(await pending).toMatchObject({
      code: "23514",
      message:
        "A client with active contacts needs exactly one primary contact",
    });
    await t1.client.query("ROLLBACK");
    expect(await invariantHolds(clientId)).toBe(true);
  });

  it("READ COMMITTED with deferred checks (as the services run): one of the two commits fails", async () => {
    const { clientId, contactId } = await clientWithOnePrimary();
    const t2 = await openConnection();
    const t1 = await openConnection();
    await t2.client.query("BEGIN");
    await t1.client.query("BEGIN");
    await t2.client.query(DEACTIVATE, [contactId]);
    await t1.client.query(INSERT_ACTIVE, [clientId]);
    // t2 commits first; its check holds the lock only during the commit.
    await t2.client.query("COMMIT");
    const err = await pgErrorOf(t1.client.query("COMMIT"));
    expect(err?.code).toBe("23514");
    expect(await invariantHolds(clientId)).toBe(true);
  });

  it("SERIALIZABLE: the database aborts one transaction with a serialization failure", async () => {
    const { clientId, contactId } = await clientWithOnePrimary();
    const t2 = await openConnection();
    const t1 = await openConnection();
    for (const t of [t1, t2]) {
      await t.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await t.client.query("SET CONSTRAINTS ALL IMMEDIATE");
      // Take each snapshot now, before either change.
      await t.client.query(
        "select 1 from client_contact where client_id = $1",
        [clientId],
      );
    }
    await t2.client.query(DEACTIVATE, [contactId]);
    const pending = pgErrorOf(t1.client.query(INSERT_ACTIVE, [clientId]));
    await waitUntilBlocked(t1.pid);
    await t2.client.query("COMMIT");
    // The insert's check (old snapshot) passes or fails; either way the
    // transaction must not commit.
    let err = await pending;
    if (!err) err = await pgErrorOf(t1.client.query("COMMIT"));
    expect(["40001", "23514"]).toContain(err?.code);
    await t1.client.query("ROLLBACK");
    expect(await invariantHolds(clientId)).toBe(true);
  });

  it("REPEATABLE READ is refused: the check cannot see concurrent commits there", async () => {
    const { clientId } = await clientWithOnePrimary();
    const t = await openConnection();
    await t.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await t.client.query("SET CONSTRAINTS ALL IMMEDIATE");
    const err = await pgErrorOf(t.client.query(INSERT_ACTIVE, [clientId]));
    expect(err?.code).toBe("0A000");
  });

  it("the services (READ COMMITTED, client row locked) keep the invariant", async () => {
    const { clientId } = await clientWithOnePrimary();
    await addContact(ctx.superAdmin, {
      clientId,
      name: "Second",
      email: "second@example.test",
    });
    expect(await invariantHolds(clientId)).toBe(true);
  });
});
