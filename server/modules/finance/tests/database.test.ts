// Database rules of migration 0014 (direct SQL, the last line of defence):
// constraints, generated columns, guard triggers, the deferred refund
// limits, isolation, the Projects pricing guard, privileges and the
// migration text. Synthetic data only.
//
// Needs migration 0014 (generated statements plus the custom guard SQL
// appended below them) applied to the test database.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { pgErrorOf, releaseConnections } from "@/test/locks";
import { PRICING_FINANCE_GUARD_MESSAGES } from "../../projects/pricing-service";
import {
  type Sql,
  archiveProject,
  completeProject,
  expectDbError,
  insertProject,
  insertTask,
  joinTeam,
  makeWorld,
  person,
  tx,
} from "../../tasks/tests/helpers";
import { daysAgo, insertEntry } from "../../timesheets/tests/helpers";
import { FINANCE_DB_MESSAGES as M } from "../constants";
import { FINANCE_GUARD_MESSAGES } from "../errors";

const MIGRATIONS = join(process.cwd(), "db/migrations");
const migrationFile = readdirSync(MIGRATIONS).find((f) =>
  /^0014_.*\.sql$/.test(f),
);
const MIGRATION = migrationFile
  ? readFileSync(join(MIGRATIONS, migrationFile), "utf8")
  : "";

const FIN_TABLES = [
  "finance_currency",
  "project_finance",
  "project_rate_period",
  "task_price",
  "finance_fee_rule",
  "finance_transaction",
  "employee_cost_rate",
  "finance_cost_recalculation",
  "time_entry_cost",
];

let boss: string;
let clientId: string;
let projectId: string;

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
  ({ boss, clientId } = await makeWorld());
  projectId = await insertProject(pool, clientId, boss);
  await pool.query(
    `insert into project_pricing (project_id, pricing_model, currency_code, agreed_amount, created_by, updated_by)
     values ($1, 'fixed', 'USD', 1000, $2, $2)`,
    [projectId, boss],
  );
});

afterEach(async () => {
  await releaseConnections();
});

const q = (sql: string, params: unknown[] = []) =>
  pgErrorOf(pool.query(sql, params));

let reqCounter = 0;
const hash = () => (reqCounter += 1).toString(16).padStart(64, "0");

interface Row {
  kind?: "payment" | "refund" | "exemption";
  project?: string;
  task?: string | null;
  on?: string;
  currency?: string;
  amount?: string;
  rate?: string | null;
  contract?: string;
  settled?: string;
  mfee?: string;
  pfee?: string;
  refundOf?: string | null;
  reason?: string | null;
}

async function insertTx(c: Sql, r: Row = {}): Promise<string> {
  const kind = r.kind ?? "payment";
  const amount = r.amount ?? "100";
  const { rows } = await c.query<{ id: string }>(
    `insert into finance_transaction
       (project_id, task_id, kind, occurred_on, currency_code, amount, usd_rate, contract_currency,
        settled_amount, marketplace_fee, processing_fee, refund_of_id, reason,
        client_request_id, request_hash, created_by, updated_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, gen_random_uuid(), $14, $15, $15)
     returning id`,
    [
      r.project ?? projectId,
      r.task ?? null,
      kind,
      r.on ?? "2026-01-10",
      r.currency ?? "USD",
      amount,
      r.rate === undefined ? (kind === "exemption" ? null : "1") : r.rate,
      r.contract ?? "USD",
      r.settled ?? amount,
      r.mfee ?? "0",
      r.pfee ?? "0",
      r.refundOf ?? null,
      r.reason ?? (kind === "exemption" ? "Synthetic waiver" : null),
      hash(),
      boss,
    ],
  );
  return rows[0].id;
}

const voidSql = (id: string, replacedBy: string | null = null) =>
  `update finance_transaction set voided_at = now(), voided_by = '${boss}', void_reason = 'Synthetic',
     replaced_by_id = ${replacedBy ? `'${replacedBy}'` : "null"}, version = version + 1 where id = '${id}'`;

describe("migration 0014", () => {
  it("exists and raises every guard message the application translates", () => {
    expect(migrationFile, "generate 0014 first").toBeDefined();
    const text = MIGRATION.replaceAll("''", "'");
    for (const message of Object.values(M))
      expect(text, message).toContain(message);
    for (const message of Object.keys(FINANCE_GUARD_MESSAGES)) {
      expect(Object.values(M)).toContain(message);
    }
    for (const message of Object.values(PRICING_FINANCE_GUARD_MESSAGES)) {
      expect(text, message).toContain(message);
    }
  });

  it("never grants DELETE or TRUNCATE on finance tables to the runtime role", () => {
    const grants = readFileSync(
      join(process.cwd(), "db/provisioning/runtime-privileges.sql"),
      "utf8",
    );
    const lines = grants.split("\n").filter((l) => l.startsWith("GRANT"));
    for (const t of FIN_TABLES) {
      const mine = lines.filter((l) => l.includes(`"${t}"`));
      expect(mine.length, t).toBeGreaterThan(0);
      for (const l of mine) expect(l).not.toMatch(/DELETE|TRUNCATE/);
    }
  });

  it("seeds USD as an always-active currency", async () => {
    const { rows } = await pool.query(
      "select is_active from finance_currency where code = 'USD'",
    );
    expect(rows).toEqual([{ is_active: true }]);
    expect(
      await q(
        "update finance_currency set is_active = false, version = version + 1 where code = 'USD'",
      ),
    ).not.toBeNull();
  });
});

describe("finance_transaction constraints", () => {
  it("stores the USD value as round(amount × rate, 2)", async () => {
    const id = await insertTx(pool, {
      currency: "EUR",
      amount: "100.005",
      rate: "1.1",
      settled: "108",
    });
    const { rows } = await pool.query(
      "select amount_usd from finance_transaction where id = $1",
      [id],
    );
    expect(rows[0].amount_usd).toBe("110.01");
  });

  it("refuses zero or negative amounts, fees above the amount, bad rates", async () => {
    await expect(insertTx(pool, { amount: "0" })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      insertTx(pool, { mfee: "60", pfee: "50" }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(insertTx(pool, { rate: "1.1" })).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      insertTx(pool, { currency: "EUR", rate: "0" }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(insertTx(pool, { rate: null })).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("refuses an amount whose USD value would overflow", async () => {
    await expect(
      insertTx(pool, {
        currency: "EUR",
        amount: "999999999999999",
        rate: "2",
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("settled amount equals the amount in the contract currency", async () => {
    await expect(insertTx(pool, { settled: "90" })).rejects.toMatchObject({
      code: "23514",
    });
    // Cross-currency: any positive credited amount.
    await insertTx(pool, {
      currency: "EUR",
      contract: "USD",
      amount: "100",
      rate: "1.1",
      settled: "108",
    });
  });

  it("an exemption: reason, contract currency, no rate, fees or reference", async () => {
    await insertTx(pool, { kind: "exemption", amount: "50" });
    await expect(
      insertTx(pool, { kind: "exemption", reason: " " }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertTx(pool, { kind: "exemption", rate: "1" }),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertTx(pool, {
        kind: "exemption",
        currency: "EUR",
        contract: "USD",
        settled: "50",
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("one record per creator and request id", async () => {
    const id = await insertTx(pool);
    const err = await q(
      `insert into finance_transaction (project_id, kind, occurred_on, currency_code, amount, usd_rate,
         contract_currency, settled_amount, client_request_id, request_hash, created_by, updated_by)
       select project_id, kind, occurred_on, currency_code, amount, usd_rate, contract_currency,
         settled_amount, client_request_id, request_hash, created_by, updated_by
       from finance_transaction where id = $1`,
      [id],
    );
    expectDbError(err, "23505");
  });

  it("a task must belong to the project (composite foreign key)", async () => {
    const other = await insertProject(pool, clientId, boss);
    const task = await insertTask(pool, other, boss);
    await expect(insertTx(pool, { task })).rejects.toMatchObject({
      code: "23503",
    });
  });
});

describe("finance_transaction guard", () => {
  it("never deletes or truncates", async () => {
    const id = await insertTx(pool);
    expectDbError(
      await q("delete from finance_transaction where id = $1", [id]),
      "42501",
      M.noDelete,
    );
    for (const t of FIN_TABLES) {
      expectDbError(await q(`truncate ${t} cascade`), "42501", M.noTruncate);
    }
  });

  it("refuses future dates (company timezone)", async () => {
    await expect(insertTx(pool, { on: "2999-01-01" })).rejects.toMatchObject({
      message: M.futureDate,
    });
  });

  it("refuses inserts at another version or already voided", async () => {
    const err = await q(
      `insert into finance_transaction (project_id, kind, occurred_on, currency_code, amount, usd_rate,
         contract_currency, settled_amount, client_request_id, request_hash, version, created_by, updated_by)
       values ($1, 'payment', '2026-01-01', 'USD', 10, 1, 'USD', 10, gen_random_uuid(), $2, 2, $3, $3)`,
      [projectId, hash(), boss],
    );
    expectDbError(err, "23514", M.version);
  });

  it("allows only one final void; nothing else ever changes", async () => {
    const id = await insertTx(pool);
    expectDbError(
      await q(
        "update finance_transaction set amount = 1, version = version + 1 where id = $1",
        [id],
      ),
      "42501",
      M.immutable,
    );
    expect(await q(voidSql(id))).toBeNull();
    expectDbError(await q(voidSql(id)), "42501", M.voided);
  });

  it("only READ COMMITTED writes", async () => {
    const err = await tx((c) => insertTx(c), "REPEATABLE READ");
    expectDbError(err, "0A000", M.isolation);
  });

  it("archived project or client: read-only", async () => {
    const id = await insertTx(pool);
    await completeProject(pool, projectId);
    await archiveProject(pool, projectId);
    await expect(insertTx(pool)).rejects.toMatchObject({
      message: M.archivedProject,
    });
    expectDbError(await q(voidSql(id)), "42501", M.archivedProject);
    await pool.query(
      "update client set status = 'inactive', deactivated_at = now(), archived_at = now() where id = $1",
      [clientId],
    );
    await expect(insertTx(pool)).rejects.toMatchObject({
      message: M.archivedClient,
    });
    expectDbError(await q(voidSql(id)), "42501", M.archivedClient);
  });

  it("payments, exemptions and rate periods use the project's contract currency", async () => {
    for (const kind of ["payment", "exemption"] as const) {
      await expect(
        insertTx(pool, {
          kind,
          currency: "EUR",
          contract: "EUR",
          rate: kind === "payment" ? "1.1" : null,
        }),
      ).rejects.toMatchObject({ code: "23514", message: M.contractCurrency });
    }
    expectDbError(
      await q(
        `insert into project_rate_period (project_id, rate_kind, effective_from, amount, currency_code, created_by, updated_by)
         values ($1, 'hourly_rate', '2026-02-01', 60, 'EUR', $2, $2)`,
        [projectId, boss],
      ),
      "23514",
      M.contractCurrency,
    );
    // No pricing: no contract currency, so no payment.
    const unpriced = await insertProject(pool, clientId, boss);
    await expect(insertTx(pool, { project: unpriced })).rejects.toMatchObject({
      message: M.contractCurrency,
    });
  });

  it("a payment with active refunds cannot be voided", async () => {
    const p = await insertTx(pool);
    const r = await insertTx(pool, {
      kind: "refund",
      refundOf: p,
      amount: "10",
      on: "2026-01-11",
    });
    expectDbError(await q(voidSql(p)), "23514", M.voidWithRefunds);
    expect(await q(voidSql(r))).toBeNull();
    expect(await q(voidSql(p))).toBeNull();
  });
});

describe("refunds (direct SQL)", () => {
  it("must target an active payment of the same project, currency and task", async () => {
    const p = await insertTx(pool);
    const other = await insertProject(pool, clientId, boss);
    await expect(
      insertTx(pool, { kind: "refund", refundOf: p, project: other }),
    ).rejects.toMatchObject({ message: M.refundTarget });
    await expect(
      insertTx(pool, {
        kind: "refund",
        refundOf: p,
        currency: "EUR",
        rate: "1.1",
        settled: "10",
      }),
    ).rejects.toMatchObject({ message: M.refundTarget });
    const r = await insertTx(pool, {
      kind: "refund",
      refundOf: p,
      amount: "1",
    });
    await expect(
      insertTx(pool, { kind: "refund", refundOf: r }),
    ).rejects.toMatchObject({
      message: M.refundTarget,
    });
    const v = await insertTx(pool);
    await pool.query(voidSql(v));
    await expect(
      insertTx(pool, { kind: "refund", refundOf: v }),
    ).rejects.toMatchObject({
      message: M.refundTarget,
    });
  });

  it("cannot be dated before the payment", async () => {
    const p = await insertTx(pool, { on: "2026-01-10" });
    await expect(
      insertTx(pool, {
        kind: "refund",
        refundOf: p,
        on: "2026-01-09",
        amount: "1",
      }),
    ).rejects.toMatchObject({ message: M.refundDate });
  });

  it("totals never exceed the amount, settled amount or each fee (checked at commit)", async () => {
    const p = await insertTx(pool, { amount: "100", mfee: "10", pfee: "3" });
    expect(
      await tx((c) =>
        insertTx(c, { kind: "refund", refundOf: p, amount: "60" }),
      ),
    ).toBeNull();
    expectDbError(
      await tx((c) =>
        insertTx(c, { kind: "refund", refundOf: p, amount: "41" }),
      ),
      "23514",
      M.refundLimit,
    );
    expectDbError(
      await tx((c) =>
        insertTx(c, { kind: "refund", refundOf: p, amount: "20", mfee: "11" }),
      ),
      "23514",
      M.refundLimit,
    );
    expectDbError(
      await tx((c) =>
        insertTx(c, { kind: "refund", refundOf: p, amount: "20", pfee: "4" }),
      ),
      "23514",
      M.refundLimit,
    );
    expect(
      await tx((c) =>
        insertTx(c, {
          kind: "refund",
          refundOf: p,
          amount: "40",
          mfee: "10",
          pfee: "0",
        }),
      ),
    ).toBeNull();
  });

  it("cross-currency: the settled total is limited too", async () => {
    const p = await insertTx(pool, {
      currency: "EUR",
      contract: "USD",
      amount: "100",
      rate: "1.1",
      settled: "108",
    });
    expectDbError(
      await tx((c) =>
        insertTx(c, {
          kind: "refund",
          refundOf: p,
          currency: "EUR",
          contract: "USD",
          amount: "50",
          rate: "1.1",
          settled: "109",
        }),
      ),
      "23514",
      M.refundLimit,
    );
  });
});

describe("void + replacement", () => {
  it("the replacement is a new record of the same kind and project, from this transaction", async () => {
    const a = await insertTx(pool);
    const b = await insertTx(pool);
    // b was not inserted in the voiding transaction.
    expectDbError(
      await tx((c) => c.query(voidSql(a, b))),
      "23514",
      M.replacement,
    );
    // Wrong kind.
    expectDbError(
      await tx(async (c) => {
        const e = await insertTx(c, { kind: "exemption", amount: "5" });
        await c.query(voidSql(a, e));
      }),
      "23514",
      M.replacement,
    );
    // Correct: inserted here, same kind and project.
    expect(
      await tx(async (c) => {
        const n = await insertTx(c, { amount: "90" });
        await c.query(voidSql(a, n));
      }),
    ).toBeNull();
  });

  it("one original per replacement, never itself", async () => {
    const a = await insertTx(pool);
    const b = await insertTx(pool);
    expectDbError(
      await tx(async (c) => {
        const n = await insertTx(c);
        await c.query(voidSql(a, n));
        await c.query(voidSql(b, n));
      }),
      "23505",
    );
    expectDbError(await q(voidSql(a, a)), "23514");
  });

  it("a failure rolls the replacement back too", async () => {
    const a = await insertTx(pool);
    const before = (
      await pool.query("select count(*)::int n from finance_transaction")
    ).rows[0].n;
    await tx(async (c) => {
      const n = await insertTx(c, { kind: "exemption", amount: "5" });
      await c.query(voidSql(a, n));
    });
    expect(
      (await pool.query("select count(*)::int n from finance_transaction"))
        .rows[0].n,
    ).toBe(before);
  });
});

describe("rate periods, fee rules and task prices", () => {
  it("one active rate per project, kind and date; monthly periods start on the 1st", async () => {
    const ins = (from: string, kind = "hourly_rate") =>
      pool.query(
        `insert into project_rate_period (project_id, rate_kind, effective_from, amount, currency_code, created_by, updated_by)
         values ($1, $2, $3, 60, 'USD', $4, $4) returning id`,
        [projectId, kind, from, boss],
      );
    const { rows } = await ins("2026-02-01");
    await expect(ins("2026-02-01")).rejects.toMatchObject({ code: "23505" });
    await expect(ins("2026-02-15", "monthly_amount")).rejects.toMatchObject({
      code: "23514",
    });
    expectDbError(
      await q(
        "update project_rate_period set amount = 61, version = version + 1 where id = $1",
        [rows[0].id],
      ),
      "42501",
      M.immutable,
    );
    expect(
      await q(
        "update project_rate_period set voided_at = now(), voided_by = $2, void_reason = 'x', version = version + 1 where id = $1",
        [rows[0].id, boss],
      ),
    ).toBeNull();
    await ins("2026-02-01");
  });

  it("fee rules: duplicates are refused even with null dimensions", async () => {
    const ins = () =>
      pool.query(
        `insert into finance_fee_rule (kind, basis, percent, effective_from, created_by, updated_by)
         values ('processing', 'gross', 2.9, '2026-01-01', $1, $1)`,
        [boss],
      );
    await ins();
    await expect(ins()).rejects.toMatchObject({ code: "23505" });
  });

  it("fee rules: marketplace rules use the gross basis; a task needs its project", async () => {
    await expect(
      pool.query(
        `insert into finance_fee_rule (kind, basis, percent, effective_from, created_by, updated_by)
         values ('marketplace', 'after_marketplace_fee', 10, '2026-01-01', $1, $1)`,
        [boss],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        `insert into finance_fee_rule (kind, basis, effective_from, created_by, updated_by)
         values ('processing', 'gross', '2026-01-01', $1, $1)`,
        [boss],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("task prices: explicit zero allowed, negative refused, task in the project", async () => {
    const task = await insertTask(pool, projectId, boss);
    const ins = (amount: string | null, t = task, p = projectId) =>
      pool.query(
        `insert into task_price (task_id, project_id, amount, currency_code, created_by, updated_by)
         values ($1, $2, $3, 'USD', $4, $4)`,
        [t, p, amount, boss],
      );
    await expect(ins("-1")).rejects.toMatchObject({ code: "23514" });
    await ins("0");
    const other = await insertProject(pool, clientId, boss);
    const t2 = await insertTask(pool, projectId, boss);
    await expect(ins("5", t2, other)).rejects.toMatchObject({ code: "23503" });
  });
});

describe("Projects pricing guard", () => {
  const editPricing = (c: Sql, currency = "USD", amount = "2000") =>
    c.query(
      `update project_pricing set agreed_amount = $2, currency_code = $3, version = version + 1 where project_id = $1`,
      [projectId, amount, currency],
    );

  it("leaves projects without financial records alone", async () => {
    expect(await tx((c) => editPricing(c))).toBeNull();
    expectDbError(
      await tx((c) => editPricing(c), "REPEATABLE READ"),
      "0A000",
      M.isolation,
    );
  });

  it("after a financial record: only with project_finance written in the same transaction", async () => {
    await insertTx(pool);
    expectDbError(
      await tx((c) => editPricing(c)),
      "42501",
      PRICING_FINANCE_GUARD_MESSAGES.throughFinance,
    );
    expect(
      await tx(async (c) => {
        await c.query(
          `insert into project_finance (project_id, created_by, updated_by) values ($1, $2, $2)
           on conflict (project_id) do update set version = project_finance.version + 1`,
          [projectId, boss],
        );
        await editPricing(c);
      }),
    ).toBeNull();
  });

  it("a voided record still counts as history", async () => {
    const id = await insertTx(pool);
    await pool.query(voidSql(id));
    expectDbError(
      await tx((c) => editPricing(c)),
      "42501",
      PRICING_FINANCE_GUARD_MESSAGES.throughFinance,
    );
  });

  it("the contract currency never changes while active records use another", async () => {
    await insertTx(pool);
    expectDbError(
      await tx(async (c) => {
        await c.query(
          `insert into project_finance (project_id, created_by, updated_by) values ($1, $2, $2)
           on conflict (project_id) do update set version = project_finance.version + 1`,
          [projectId, boss],
        );
        await editPricing(c, "EUR");
      }),
      "23514",
      PRICING_FINANCE_GUARD_MESSAGES.currency,
    );
  });
});

describe("cost tables (schema for Batch 2)", () => {
  it("recalculations are append-only", async () => {
    const { rows } = await pool.query(
      `insert into finance_cost_recalculation (from_date, to_date, reason, created_by)
       values ('2026-01-01', '2026-01-31', 'Synthetic', $1) returning id`,
      [boss],
    );
    expectDbError(
      await q(
        "update finance_cost_recalculation set reason = 'x' where id = $1",
        [rows[0].id],
      ),
      "42501",
      M.recalculationImmutable,
    );
    expectDbError(
      await q("delete from finance_cost_recalculation where id = $1", [
        rows[0].id,
      ]),
      "42501",
      M.noDelete,
    );
  });

  it("a snapshot matches its time entry and salary period, and is superseded once", async () => {
    const worker = await person("Cost Worker");
    await joinTeam(pool, projectId, worker);
    const entry = await insertEntry(pool, { userId: worker, projectId });
    const rate = (
      await pool.query<{ id: string }>(
        `insert into employee_cost_rate (user_id, effective_from, monthly_salary, salary_currency, monthly_minutes, usd_rate, created_by, updated_by)
         values ($1, '2020-01-01', 1000, 'USD', 9600, 1, $2, $2) returning id`,
        [worker, boss],
      )
    ).rows[0].id;
    const snapshot = (minutes: number, cost: string, workDate = daysAgo(1)) =>
      q(
        `insert into time_entry_cost (time_entry_id, entry_version, user_id, project_id, work_date, duration_minutes, cost_rate_id, cost_usd, created_by)
         values ($1, 1, $2, $3, $4, $5, $6, $7, $8)`,
        [entry, worker, projectId, workDate, minutes, rate, cost, boss],
      );
    // 60 minutes × 1000 ÷ 9600 = 6.25.
    expectDbError(await snapshot(60, "6.26"), "23514", M.costMismatch);
    // Consistent with the salary, but not with the entry.
    expectDbError(await snapshot(120, "12.5"), "23514", M.costMismatch);
    expectDbError(
      await snapshot(60, "6.25", daysAgo(2)),
      "23514",
      M.costMismatch,
    );
    expect(await snapshot(60, "6.25")).toBeNull();

    const recalculation = (
      await pool.query<{ id: string }>(
        `insert into finance_cost_recalculation (from_date, to_date, reason, created_by)
         values ('2026-01-01', '2026-01-31', 'Synthetic', $1) returning id`,
        [boss],
      )
    ).rows[0].id;
    const supersede = () =>
      q(
        "update time_entry_cost set superseded_at = now(), superseded_by_recalculation_id = $1 where time_entry_id = $2",
        [recalculation, entry],
      );
    expectDbError(
      await q("update time_entry_cost set cost_usd = 1"),
      "42501",
      M.costImmutable,
    );
    expect(await supersede()).toBeNull();
    expectDbError(await supersede(), "42501", M.costImmutable);
  });

  it("salary periods: USD uses rate 1; minutes within a month", async () => {
    const ins = (currency: string, rate: string, minutes = 9600) =>
      pool.query(
        `insert into employee_cost_rate (user_id, effective_from, monthly_salary, salary_currency, monthly_minutes, usd_rate, created_by, updated_by)
         values ($1, '2026-01-01', 1000, $2, $3, $4, $1, $1)`,
        [boss, currency, minutes, rate],
      );
    await expect(ins("USD", "1.2")).rejects.toMatchObject({ code: "23514" });
    await expect(ins("USD", "1", 0)).rejects.toMatchObject({ code: "23514" });
    await expect(ins("USD", "1", 44641)).rejects.toMatchObject({
      code: "23514",
    });
    await ins("USD", "1");
    await expect(ins("USD", "1")).rejects.toMatchObject({ code: "23505" });
  });
});
