// Concurrency of tags and commissions. SQL races are deterministic (the
// second transaction must block on a lock of the first); service races run
// the real services in parallel and check the outcome. No deadlock is
// expected here, but the lock order is not claimed deadlock-free.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  type Sql,
  archiveProject,
  completeProject,
  deactivateRow,
  expectDbError,
  expectNoDeadlock,
  race,
  removeFromTeamSql,
} from "../../tasks/tests/helpers";
import { TAG_DB_MESSAGES as M } from "../constants";
import { correctRate, listRates } from "../rule-service";
import { changeTagStatus, correctCommission } from "../status-service";
import {
  type TagWorld,
  developer,
  ledger,
  makeProject,
  move,
  net,
  newTag,
  rateFrom,
  tagRow,
  tagSnapshot,
  tagWorld,
  taggedTag,
} from "./helpers";

let w: TagWorld;
beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await tagWorld();
});
afterEach(async () => {
  await releaseConnections();
});

/** Tags a pending record with one developer, in plain SQL. */
const tagSql = async (c: Sql, id: string, dev: string) => {
  await c.query(
    "update tag set status = 'tagged', status_date = '2026-02-12', version = version + 1 where id = $1",
    [id],
  );
  await c.query(
    `insert into tag_commission (tag_id, kind, cause, rule_id, amount, entry_date)
     select $1, 'commission', 'tagged', r.id, r.amount, '2026-02-12'
       from tag_commission_rule r where r.voided_at is null limit 1`,
    [id],
  );
  await c.query(
    `insert into tag_commission_share (commission_id, user_id, amount)
     select id, $2, 30 from tag_commission where tag_id = $1`,
    [id, dev],
  );
};

const outcomes = async (runs: Promise<unknown>[]) =>
  (await Promise.all(runs.map(errorCode))).sort();

describe("service races", () => {
  it("parallel tagging of one record records one commission", async () => {
    const id = await newTag(w);
    const input = {
      tagId: id,
      expectedVersion: 1,
      status: "tagged",
      effectiveOn: "2026-02-12",
    };
    expect(
      await outcomes([
        changeTagStatus(w.boss.actor, input),
        changeTagStatus(w.boss.actor, input),
        changeTagStatus(w.boss.actor, input),
      ]),
    ).toEqual(["CONFLICT", "CONFLICT", "OK"]);
    expect(await ledger(id)).toHaveLength(1);
  });

  it("parallel tagging of the same customer in two projects tags one", async () => {
    const other = await makeProject(w.boss.actor);
    const dev = await developer(other.projectId);
    const customerEmail = "race@example.test";
    const a = await newTag(w, { customerEmail });
    const b = await newTag(w, {
      customerEmail,
      projectId: other.projectId,
      developerUserIds: [dev],
    });
    expect(
      await outcomes([
        move(w.boss.actor, a, "tagged"),
        move(w.boss.actor, b, "tagged"),
      ]),
    ).toEqual(["CONFLICT", "OK"]);
    expect((await net(a)) + (await net(b))).toBe(30);
  });

  it("a correction and a disassociation in parallel: one wins, the ledger balances", async () => {
    const id = await taggedTag(w);
    expect(
      await outcomes([
        correctCommission(w.boss.actor, {
          tagId: id,
          expectedVersion: 2,
          developerUserIds: [w.devs[0]],
          reason: "Synthetic",
        }),
        move(w.boss.actor, id, "disassociated", "2026-03-01", {
          expectedVersion: 2,
        }),
      ]),
    ).toEqual(["CONFLICT", "OK"]);
    const { status } = await tagRow(id);
    expect(await net(id)).toBe(status === "tagged" ? 30 : 0);
  });

  it("parallel corrections of one rate leave one replacement", async () => {
    const [g] = (await listRates(w.boss.actor)).rows;
    const fix = (amount: string) =>
      correctRate(w.boss.actor, {
        ruleId: g.id,
        expectedVersion: 1,
        reason: "Synthetic",
        replacement: { amount, effectiveFrom: "2026-01-01" },
      });
    expect(await outcomes([fix("31"), fix("32")])).toEqual(["CONFLICT", "OK"]);
    expect((await listRates(w.boss.actor)).rows).toHaveLength(1);
  });

  it("parallel rates from one date: one is stored", async () => {
    expect(
      await outcomes([
        rateFrom(w.boss.actor, null, "41", "2026-07-01"),
        rateFrom(w.boss.actor, null, "42", "2026-07-01"),
      ]),
    ).toEqual(["CONFLICT", "OK"]);
  });
});

describe("SQL races", () => {
  it("tagging waits for a team removal and is then refused", async () => {
    const id = await newTag(w, { developerUserIds: [w.devs[0]] });
    const r = await race(
      (c) => removeFromTeamSql(c, w.projectId, w.devs[0], w.boss.user.id),
      (c) => tagSql(c, id, w.devs[0]),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.notEligible);
    expect(await ledger(id)).toEqual([]);
  });

  it("tagging waits for a deactivation and is then refused", async () => {
    const id = await newTag(w, { developerUserIds: [w.devs[0]] });
    const r = await race(
      (c) => deactivateRow(c, w.devs[0]),
      (c) => tagSql(c, id, w.devs[0]),
    );
    expectNoDeadlock(r);
    expectDbError(r.second, "23514", M.notEligible);
  });

  it("a deactivation waits for a tagging; the commission stays", async () => {
    const id = await newTag(w, { developerUserIds: [w.devs[0]] });
    const r = await race(
      (c) => tagSql(c, id, w.devs[0]),
      (c) => deactivateRow(c, w.devs[0]),
    );
    expect(r).toEqual({ first: null, second: null });
    expect(await net(id)).toBe(30);
  });

  it("tagging waits for a project archive and is then refused", async () => {
    const id = await newTag(w, { developerUserIds: [w.devs[0]] });
    // Only a closed project can be archived; a completed one still accepts
    // tagging, so the archive alone causes the refusal.
    await completeProject(pool, w.projectId);
    const before = await tagSnapshot(id);
    const r = await race(
      (c) => archiveProject(c, w.projectId),
      (c) => tagSql(c, id, w.devs[0]),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "42501", M.archivedProject);
    expect(await tagSnapshot(id)).toEqual(before);
    expect(await ledger(id)).toEqual([]);
  });

  it("voiding a rate waits for a tagging that uses it", async () => {
    const id = await newTag(w, { developerUserIds: [w.devs[0]] });
    const r = await race(
      (c) => tagSql(c, id, w.devs[0]),
      (c) =>
        c.query(
          "update tag_commission_rule set voided_at = now(), void_reason = 'x', version = version + 1",
        ),
    );
    expect(r).toEqual({ first: null, second: null });
    expect(await net(id)).toBe(30);
  });

  it("the second of two taggings of one customer is refused after waiting", async () => {
    const other = await makeProject(w.boss.actor);
    const dev = await developer(other.projectId);
    const customerEmail = "race@example.test";
    const a = await newTag(w, {
      customerEmail,
      developerUserIds: [w.devs[0]],
    });
    const b = await newTag(w, {
      customerEmail,
      projectId: other.projectId,
      developerUserIds: [dev],
    });
    const r = await race(
      (c) => tagSql(c, a, w.devs[0]),
      (c) => tagSql(c, b, dev),
    );
    expect(r.first).toBeNull();
    expectDbError(r.second, "23505");
    const { rows } = await pool.query(
      "select count(*)::int as n from tag where status = 'tagged'",
    );
    expect(rows[0].n).toBe(1);
  });
});
