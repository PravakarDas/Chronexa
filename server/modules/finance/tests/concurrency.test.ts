// Concurrency of the ledger (FN5). SQL races are deterministic — the
// second transaction must block on a lock held by the first
// (waitUntilBlocked, never a sleep) — and include commits, so the deferred
// refund limits count. Service races run the real services in parallel and
// check the outcome. A deadlock or serialisation failure would be a
// retryable conflict; none is expected here, but the lock order is not
// claimed deadlock-free (DATABASE.md "Finance lock order").
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  type Sql,
  expectDbError,
  expectNoDeadlock,
  race,
} from "../../tasks/tests/helpers";
import { FINANCE_DB_MESSAGES as M } from "../constants";
import {
  correctTransaction,
  recordPayment,
  recordRefund,
} from "../ledger-service";
import { financeWorld, pay, paymentInput, refundInput } from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

let n = 0;
const refundSql = (c: Sql, paymentId: string, amount: string, userId: string) =>
  c.query(
    `insert into finance_transaction (project_id, kind, occurred_on, currency_code, amount, usd_rate,
       contract_currency, settled_amount, refund_of_id, client_request_id, request_hash, created_by, updated_by)
     select project_id, 'refund', occurred_on, currency_code, $2, usd_rate, contract_currency, $2, id,
       gen_random_uuid(), $3, $4, $4
     from finance_transaction where id = $1`,
    [paymentId, amount, (n += 1).toString(16).padStart(64, "0"), userId],
  );

/** Committed state of the project's ledger after a race. */
async function ledger(paymentId: string) {
  const { rows } = await pool.query(
    `select p.voided_at is not null as voided,
       coalesce(sum(r.amount) filter (where r.voided_at is null), 0)::float8 as refunded
     from finance_transaction p left join finance_transaction r on r.refund_of_id = p.id
     where p.id = $1 group by p.id`,
    [paymentId],
  );
  return rows[0];
}

describe("refund races", () => {
  it("two direct SQL refunds of one payment cannot exceed it together", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const r = await race(
      (c) => refundSql(c, p.transactionId!, "60", w.boss.user.id),
      (c) => refundSql(c, p.transactionId!, "60", w.boss.user.id),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.refundLimit);
    expect(await ledger(p.transactionId!)).toEqual({
      voided: false,
      refunded: 60,
    });
  });

  it("two service refunds in parallel: one succeeds, the other is refused whole", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const results = await Promise.allSettled([
      recordRefund(
        w.boss.actor,
        refundInput(p.transactionId!, { amount: "60" }),
      ),
      recordRefund(
        w.boss.actor,
        refundInput(p.transactionId!, { amount: "60" }),
      ),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((x) => x.status === "rejected");
    expect(refused?.reason).toMatchObject({ code: "CONFLICT" });
    expect(await ledger(p.transactionId!)).toEqual({
      voided: false,
      refunded: 60,
    });
  });

  it("voiding a payment races a refund: never a voided payment with an active refund", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const voidSql = (c: Sql, id: string) =>
      c.query(
        `update finance_transaction set voided_at = now(), voided_by = $2, void_reason = 'Synthetic',
           version = version + 1 where id = $1`,
        [id, w.boss.user.id],
      );
    const r = await race(
      (c) => voidSql(c, p.transactionId!),
      (c) => refundSql(c, p.transactionId!, "10", w.boss.user.id),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.refundTarget);
    expect(await ledger(p.transactionId!)).toEqual({
      voided: true,
      refunded: 0,
    });
    // The other order: the refund commits first, so the void is refused.
    const p2 = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const r2 = await race(
      (c) => refundSql(c, p2.transactionId!, "10", w.boss.user.id),
      (c) => voidSql(c, p2.transactionId!),
    );
    expectNoDeadlock(r2);
    expect(r2.first).toBeNull();
    expectDbError(r2.second, "23514", M.voidWithRefunds);
    expect(await ledger(p2.transactionId!)).toEqual({
      voided: false,
      refunded: 10,
    });
  });

  it("two corrections of one payment in parallel: one replacement, nothing counted twice", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const correct = () =>
      correctTransaction(w.boss.actor, {
        transactionId: p.transactionId!,
        expectedVersion: 1,
        reason: "Synthetic",
        replacement: paymentInput(w.projectId, { amount: "90" }),
      });
    const results = await Promise.allSettled([correct(), correct()]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const { rows } = await pool.query(
      "select sum(amount)::float8 total from finance_transaction where voided_at is null",
    );
    expect(rows[0].total).toBe(90);
  });
});

describe("payment races", () => {
  it("parallel payments never bypass the overpayment confirmation", async () => {
    const w = await financeWorld({ agreedAmount: "100" });
    const results = await Promise.all([
      recordPayment(w.boss.actor, paymentInput(w.projectId, { amount: "60" })),
      recordPayment(w.boss.actor, paymentInput(w.projectId, { amount: "60" })),
    ]);
    expect(results.filter((r) => r.transactionId !== null)).toHaveLength(1);
    expect(results.filter((r) => r.needsConfirmation)).toHaveLength(1);
  });

  it("the same request sent twice in parallel records once", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const input = paymentInput(w.projectId, { amount: "10" });
    const [a, b] = await Promise.all([
      recordPayment(w.boss.actor, input),
      recordPayment(w.boss.actor, input),
    ]);
    expect(a.transactionId).toBe(b.transactionId);
    const { rows } = await pool.query(
      "select count(*)::int n from finance_transaction",
    );
    expect(rows[0].n).toBe(1);
  });
});
