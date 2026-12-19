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
import { recordPayment, recordRefund } from "../ledger-service";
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
    const { rows } = await pool.query(
      "select count(*)::int n from finance_transaction where kind = 'refund'",
    );
    expect(rows[0].n).toBe(1);
  });

  it("voiding a payment races a refund: never a voided payment with an active refund", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const voidSql = (c: Sql) =>
      c.query(
        `update finance_transaction set voided_at = now(), voided_by = $2, void_reason = 'Synthetic',
           version = version + 1 where id = $1`,
        [p.transactionId, w.boss.user.id],
      );
    const r = await race(voidSql, (c) =>
      refundSql(c, p.transactionId!, "10", w.boss.user.id),
    );
    expectNoDeadlock(r);
    expect(r.first).toBeNull();
    expectDbError(r.second, "23514", M.refundTarget);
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
