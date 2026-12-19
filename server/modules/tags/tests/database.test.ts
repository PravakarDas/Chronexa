// Database rules of migration 0015 with direct SQL (the last line of
// defence): no bypass of the history, the ledger, the split, eligibility or
// the rates. Also the privileges and the migration text.
//
// Needs migration 0015 (generated statements plus the custom guards appended
// below them) applied to the test database.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { pgErrorOf } from "@/test/locks";
import {
  type Sql,
  archiveProject,
  completeProject,
  deactivateRow,
  expectDbError,
  person,
  tx,
} from "../../tasks/tests/helpers";
import { TAG_DB_MESSAGES as M } from "../constants";
import { TAG_GUARD_MESSAGES } from "../errors";
import {
  type TagWorld,
  developersOnTag,
  ledger,
  makeZohoApp,
  move,
  newTag,
  rateFrom,
  tagWorld,
  taggedTag,
} from "./helpers";

const MIGRATIONS = join(process.cwd(), "db/migrations");
const file = readdirSync(MIGRATIONS).find((f) => /^0015_.*\.sql$/.test(f));
const MIGRATION = file ? readFileSync(join(MIGRATIONS, file), "utf8") : "";

let w: TagWorld;
beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  w = await tagWorld();
});

const q = (sql: string, params: unknown[] = []) =>
  pgErrorOf(pool.query(sql, params));

/** Runs statements in one committed transaction; returns the error. */
const run = (...steps: ((c: Sql) => Promise<unknown>)[]) =>
  tx(async (c) => {
    for (const s of steps) await s(c);
  });

const setStatus =
  (id: string, status: string, date: string, reason: string | null = null) =>
  (c: Sql) =>
    c.query(
      `update tag set status = $2::tag_status, status_date = $3, status_reason = $4, version = version + 1 where id = $1`,
      [id, status, date, reason],
    );

/** Inserts a ledger row with its shares. */
const entry =
  (
    tagId: string,
    shares: Record<string, string>,
    o: {
      kind?: string;
      cause?: string;
      amount?: string;
      date?: string;
      rule?: string;
      reverses?: string | null;
      replaces?: string | null;
    } = {},
  ) =>
  async (c: Sql) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into tag_commission (tag_id, kind, cause, rule_id, amount, entry_date, reverses_id, replaces_id, reason)
       values ($1, $2::tag_commission_kind, $3,
         coalesce($4::uuid, (select id from tag_commission_rule where voided_at is null order by effective_from limit 1)),
         $5, $6, $7, $8, $9) returning id`,
      [
        tagId,
        o.kind ?? "commission",
        o.cause ?? "tagged",
        o.rule ?? null,
        o.amount ?? "30",
        o.date ?? "2026-02-12",
        o.reverses ?? null,
        o.replaces ?? null,
        o.kind === "reversal" ? "Synthetic" : null,
      ],
    );
    for (const [userId, amount] of Object.entries(shares)) {
      await c.query(
        "insert into tag_commission_share (commission_id, user_id, amount) values ($1, $2, $3)",
        [rows[0].id, userId, amount],
      );
    }
  };
const halves = () => ({ [w.devs[0]]: "15", [w.devs[1]]: "15" });
const minusHalves = () => ({ [w.devs[0]]: "-15", [w.devs[1]]: "-15" });

describe("migration text and privileges", () => {
  it("raises every documented message, each with a friendly translation", () => {
    for (const m of Object.values(M)) {
      expect(MIGRATION, m).toContain(`'${m.replaceAll("'", "''")}'`);
      expect(TAG_GUARD_MESSAGES[m], m).toBeTruthy();
    }
  });

  it("grants the runtime role no deletes or ledger updates", () => {
    const grants = readFileSync(
      join(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    )
      .split("\n")
      .filter((l) => l.startsWith("GRANT"));
    const of = (table: string) =>
      grants.filter((l) => l.includes(`"${table}"`)).join("\n");
    for (const t of ["tag_commission", "tag_commission_share"]) {
      expect(of(t)).toMatch(/^GRANT SELECT, INSERT ON/);
    }
    for (const t of ["tag", "tag_commission_rule"]) {
      expect(of(t)).toMatch(/^GRANT SELECT, INSERT, UPDATE ON/);
    }
    expect(of("tag_status_change")).toMatch(/^GRANT SELECT ON/);
    expect(of("tag_developer")).toMatch(/^GRANT SELECT, INSERT, DELETE ON/);
  });
});

describe("tag", () => {
  it("is never deleted or truncated", async () => {
    const id = await taggedTag(w);
    expectDbError(
      await q("delete from tag where id = $1", [id]),
      "42501",
      M.noDelete,
    );
    for (const t of [
      "tag",
      "tag_status_change",
      "tag_developer",
      "tag_commission_rule",
      "tag_commission",
      "tag_commission_share",
    ]) {
      expectDbError(await q(`truncate ${t} cascade`), "42501", M.noTruncate);
    }
  });

  it("starts pending", async () => {
    expectDbError(
      await q(
        `insert into tag (project_id, customer_email, zoho_application_id, status, requested_on, status_date, client_request_id, request_hash)
         values ($1, 'a@example.test', $2, 'tagged', '2026-02-01', '2026-02-01', gen_random_uuid(), repeat('a', 64))`,
        [w.projectId, w.applicationId],
      ),
      "23514",
      M.startPending,
    );
  });

  it("protects identity, versions, frozen fields, dates, reasons and transitions", async () => {
    const pending = await newTag(w);
    const id = await taggedTag(w);
    const set = (tagId: string, assignments: string) =>
      q(`update tag set ${assignments}, version = version + 1 where id = $1`, [
        tagId,
      ]);
    expectDbError(
      await q("update tag set notes = 'x' where id = $1", [id]),
      "23514",
      M.version,
    );
    expectDbError(
      await set(id, "client_request_id = gen_random_uuid()"),
      "42501",
      M.identity,
    );
    expectDbError(
      await set(id, "customer_email = 'b@example.test'"),
      "42501",
      M.frozen,
    );
    expectDbError(
      await set(id, "status_date = '2026-02-20'"),
      "42501",
      M.statusDetails,
    );
    expectDbError(await set(id, "status = 'rejected'"), "23514", M.transition);
    expectDbError(
      await set(pending, "status = 'rejected'"),
      "23514",
      M.reasonRequired,
    );
    expectDbError(
      await set(
        pending,
        `status = 'tagged_before', status_date = '${addDays(companyToday(), 2)}'`,
      ),
      "23514",
      M.futureDate,
    );
    expectDbError(
      await set(
        id,
        "status = 'disassociated', status_reason = 'x', status_date = '2026-02-11'",
      ),
      "23514",
      M.disassociationDate,
    );
  });

  it("is read-only in an archived project", async () => {
    const id = await newTag(w);
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    expectDbError(
      await q(
        "update tag set notes = 'x', version = version + 1 where id = $1",
        [id],
      ),
      "42501",
      M.archivedProject,
    );
  });

  it("refuses REPEATABLE READ", async () => {
    const id = await newTag(w);
    expectDbError(
      await tx(
        (c) =>
          c.query(
            "update tag set notes = 'x', version = version + 1 where id = $1",
            [id],
          ),
        "REPEATABLE READ",
      ),
      "0A000",
      M.isolation,
    );
  });

  it("keeps an append-only status history", async () => {
    const id = await newTag(w);
    for (const sql of [
      "update tag_status_change set reason = 'x' where tag_id = $1",
      "delete from tag_status_change where tag_id = $1",
    ]) {
      expectDbError(await q(sql, [id]), "42501", M.history);
    }
  });
});

describe("developers", () => {
  it("cannot change after the final status, nor alone while tagged", async () => {
    const id = await taggedTag(w);
    const remove = (c: Sql) =>
      c.query("delete from tag_developer where tag_id = $1 and user_id = $2", [
        id,
        w.devs[0],
      ]);
    expectDbError(await run(remove), "23514", M.consistency);
    await move(w.boss.actor, id, "disassociated", "2026-03-01");
    expectDbError(await run(remove), "42501", M.developersFrozen);
    expect(await developersOnTag(id)).toEqual(w.devs);
  });
});

describe("rates", () => {
  it("cannot be edited, deleted, un-voided or overlapped", async () => {
    const rule = await rateFrom(w.boss.actor, null, "40", "2026-05-01");
    const set = (assignments: string) =>
      q(
        `update tag_commission_rule set ${assignments}, version = version + 1 where id = $1`,
        [rule],
      );
    expectDbError(await set("amount = 41"), "42501", M.ruleImmutable);
    expectDbError(
      await set("effective_from = '2026-05-02'"),
      "42501",
      M.ruleImmutable,
    );
    expectDbError(
      await q("delete from tag_commission_rule where id = $1", [rule]),
      "42501",
      M.noDelete,
    );
    expectDbError(
      await q(
        "insert into tag_commission_rule (amount, effective_from) values (1, '2026-05-01')",
      ),
      "23505",
    );
    expect(await set("voided_at = now(), void_reason = 'x'")).toBeNull();
    expectDbError(
      await set("voided_at = null, void_reason = null"),
      "42501",
      M.ruleImmutable,
    );
  });
});

describe("commission ledger", () => {
  it("accepts exactly what the services write", async () => {
    const id = await newTag(w);
    expect(
      await run(setStatus(id, "tagged", "2026-02-12"), entry(id, halves())),
    ).toBeNull();
    const [c] = await ledger(id);
    expect(
      await run(
        setStatus(id, "disassociated", "2026-03-01", "x"),
        entry(id, minusHalves(), {
          kind: "reversal",
          cause: "disassociated",
          amount: "-30",
          date: "2026-03-01",
          reverses: c.id,
        }),
      ),
    ).toBeNull();
  });

  it("a tagged record and its commission cannot exist without each other", async () => {
    const id = await newTag(w);
    expectDbError(
      await run(setStatus(id, "tagged", "2026-02-12")),
      "23514",
      M.consistency,
    );
    expectDbError(await run(entry(id, halves())), "23514", M.commissionInvalid);
    const tagged = await taggedTag(w);
    expectDbError(
      await run(setStatus(tagged, "disassociated", "2026-03-01", "x")),
      "23514",
      M.consistency,
    );
    expectDbError(
      await run(entry(tagged, halves())),
      "23514",
      M.commissionInvalid,
    );
  });

  it("checks the amount, date and rate of a commission", async () => {
    const other = await rateFrom(w.boss.actor, null, "50", "2026-06-01");
    const app = await makeZohoApp(w.boss.actor, "Synthetic Desk");
    const foreign = await rateFrom(w.boss.actor, app, "30", "2026-01-01");
    const id = await newTag(w);
    const tagged = setStatus(id, "tagged", "2026-02-12");
    for (const o of [
      { amount: "31" },
      { date: "2026-02-13" },
      { rule: other, amount: "50" },
      { rule: foreign },
    ]) {
      expectDbError(
        await run(tagged, entry(id, halves(), o)),
        "23514",
        M.commissionInvalid,
      );
    }
  });

  it("checks the split and the developers at commit", async () => {
    const id = await newTag(w);
    const tagged = setStatus(id, "tagged", "2026-02-12");
    expectDbError(
      await run(tagged, entry(id, { [w.devs[0]]: "10", [w.devs[1]]: "20" })),
      "23514",
      M.split,
    );
    const single = await newTag(w, { developerUserIds: [w.devs[0]] });
    expectDbError(
      await run(
        setStatus(single, "tagged", "2026-02-12"),
        entry(single, { [w.devs[0]]: "15" }),
      ),
      "23514",
      M.split,
    );
    expectDbError(await run(tagged, entry(id, {})), "23514", M.consistency);
    // A correct split, but not between the selected developers.
    expectDbError(
      await run(tagged, entry(id, { [w.devs[0]]: "30" })),
      "23514",
      M.consistency,
    );
    const stranger = await person();
    expectDbError(
      await run(tagged, entry(id, { [stranger]: "30" })),
      "23514",
      M.notEligible,
    );
    await deactivateRow(pool, w.devs[0]);
    expectDbError(
      await run(tagged, entry(id, halves())),
      "23514",
      M.notEligible,
    );
  });

  it("a reversal is exact, single and dated by its cause", async () => {
    const id = await taggedTag(w);
    const [c] = await ledger(id);
    const gone = setStatus(id, "disassociated", "2026-03-01", "x");
    const reverse = (shares: Record<string, string>, o = {}) =>
      entry(id, shares, {
        kind: "reversal",
        cause: "disassociated",
        amount: "-30",
        date: "2026-03-01",
        reverses: c.id,
        ...o,
      });
    for (const o of [
      { amount: "-29" },
      { date: "2026-02-12" },
      { cause: "undone" },
      { cause: "corrected" },
    ]) {
      expectDbError(
        await run(gone, reverse(minusHalves(), o)),
        "23514",
        M.reversalInvalid,
      );
    }
    expectDbError(
      await run(gone, reverse({ [w.devs[0]]: "-30" })),
      "23514",
      M.mirror,
    );
    expectDbError(
      await run(gone, reverse(minusHalves()), reverse(minusHalves())),
      "23505",
    );
    const other = await newTag(w);
    expectDbError(
      await run(
        entry(other, minusHalves(), {
          kind: "reversal",
          cause: "undone",
          amount: "-30",
          reverses: c.id,
        }),
      ),
      "23514",
      M.reversalInvalid,
    );
  });

  it("a correction needs its linked replacement", async () => {
    const id = await taggedTag(w);
    const [c] = await ledger(id);
    const reversal = entry(id, minusHalves(), {
      kind: "reversal",
      cause: "corrected",
      amount: "-30",
      reverses: c.id,
    });
    expectDbError(await run(reversal), "23514", M.consistency);
    expectDbError(
      await run(reversal, entry(id, halves())),
      "23514",
      M.commissionInvalid,
    );
    expect(
      await run(
        reversal,
        entry(id, halves(), { cause: "corrected", replaces: c.id }),
      ),
    ).toBeNull();
  });

  it("a correction cannot hide an undo or a disassociation", async () => {
    const id = await taggedTag(w);
    const [c] = await ledger(id);
    for (const [status, date] of [
      ["disassociated", "2026-03-01"],
      ["pending", companyToday()],
    ]) {
      expectDbError(
        await run(
          entry(id, minusHalves(), {
            kind: "reversal",
            cause: "corrected",
            amount: "-30",
            reverses: c.id,
          }),
          setStatus(id, status, date, "x"),
        ),
        "23514",
        M.consistency,
      );
    }
    expect(await ledger(id)).toHaveLength(1);
  });

  it("a commission cannot be moved to other details through Pending", async () => {
    const id = await taggedTag(w);
    expectDbError(
      await run(
        setStatus(id, "pending", companyToday(), "x"),
        (c) =>
          c.query(
            "update tag set customer_email = 'other@example.test', version = version + 1 where id = $1",
            [id],
          ),
        setStatus(id, "tagged", "2026-02-12"),
      ),
      "23514",
      M.consistency,
    );
  });

  it("recorded rows never change and accept no late shares", async () => {
    const id = await taggedTag(w);
    const [c] = await ledger(id);
    for (const sql of [
      "update tag_commission set entry_date = '2026-01-01' where id = $1",
      "update tag_commission_share set amount = 1 where commission_id = $1",
    ]) {
      expectDbError(await q(sql, [c.id]), "42501", M.commissionImmutable);
    }
    for (const sql of [
      "delete from tag_commission where id = $1",
      "delete from tag_commission_share where commission_id = $1",
    ]) {
      expectDbError(await q(sql, [c.id]), "42501", M.noDelete);
    }
    expectDbError(
      await q(
        "insert into tag_commission_share (commission_id, user_id, amount) values ($1, $2, 0)",
        [c.id, w.boss.user.id],
      ),
      "42501",
      M.commissionImmutable,
    );
  });
});
