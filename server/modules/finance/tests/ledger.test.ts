// The payment ledger (FN5): partial, full and over-payments, cross-currency
// settlement, refunds and their limits, exemptions, cancelled and
// non-billable projects, archive rules, void and replace with rollback,
// idempotency and warnings. Synthetic data only.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import {
  archiveProject,
  cancelProject,
  completeProject,
} from "../../tasks/tests/helpers";
import {
  correctTransaction,
  getTransaction,
  listTransactions,
  recordExemption,
  recordPayment,
  voidTransaction,
} from "../ledger-service";
import { changeFinancePricing } from "../pricing-service";
import { projectFinanceSummary } from "../valuation-service";
import {
  type FinanceWorld,
  activate,
  financeAudit,
  financeWorld,
  makePaymentMethod,
  num,
  pay,
  paymentInput,
  refund,
  refundInput,
  txRow,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const summary = (w: FinanceWorld) =>
  projectFinanceSummary(w.boss.actor, { projectId: w.projectId });

const exemptionInput = (
  projectId: string,
  amount: string,
  requestId = randomUUID(),
) => ({
  requestId,
  projectId,
  occurredOn: "2026-02-01",
  amount,
  reason: "Synthetic goodwill",
  notes: null,
  confirmationToken: null,
});

async function count(): Promise<number> {
  return (await pool.query("select count(*)::int n from finance_transaction"))
    .rows[0].n;
}

describe("payments and settlement status", () => {
  it("unpaid → partially paid → paid → overpaid (credit, with confirmation)", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    expect((await summary(w)).settlementStatus).toBe("unpaid");
    await pay(w.boss.actor, w.projectId, { amount: "400" });
    let s = await summary(w);
    expect(s.settlementStatus).toBe("partially_paid");
    expect(num(s.outstanding)).toBe(600);
    await pay(w.boss.actor, w.projectId, { amount: "600" });
    expect((await summary(w)).settlementStatus).toBe("paid");

    const over = paymentInput(w.projectId, { amount: "50" });
    const first = await recordPayment(w.boss.actor, over);
    expect(first).toMatchObject({
      needsConfirmation: true,
      transactionId: null,
      warnings: ["overpayment"],
    });
    expect(await count()).toBe(2);
    const done = await recordPayment(w.boss.actor, {
      ...over,
      confirmationToken: first.confirmationToken,
    });
    expect(done.transactionId).not.toBeNull();
    s = await summary(w);
    expect(s.settlementStatus).toBe("overpaid");
    expect(num(s.credit)).toBe(50);
  });

  it("a confirmation is void once another record commits first", async () => {
    const w = await financeWorld({ agreedAmount: "100" });
    const input = paymentInput(w.projectId, { amount: "150" });
    const first = await recordPayment(w.boss.actor, input);
    expect(first.needsConfirmation).toBe(true);
    await pay(w.boss.actor, w.projectId, { amount: "10" });
    const again = await recordPayment(w.boss.actor, {
      ...input,
      confirmationToken: first.confirmationToken,
    });
    expect(again.needsConfirmation).toBe(true);
  });

  it("cross-currency: credited in the contract currency, cash in USD at its own rate", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    await activate(w.boss.actor, "EUR");
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, {
            currencyCode: "EUR",
            amount: "100",
            usdRate: "1.1",
          }),
        ),
      ),
    ).toBe("VALIDATION");
    const r = await pay(w.boss.actor, w.projectId, {
      currencyCode: "EUR",
      amount: "100",
      usdRate: "1.1",
      settledAmount: "108",
    });
    const row = await txRow(r.transactionId!);
    expect(num(row.amount_usd)).toBe(110);
    expect(num(row.settled_amount)).toBe(108);
    expect(num((await summary(w)).outstanding)).toBe(892);
  });

  it("refuses inactive currencies, USD rates other than 1 and future dates", async () => {
    const w = await financeWorld();
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, {
            currencyCode: "GBP",
            usdRate: "1.3",
            settledAmount: "1",
          }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, { usdRate: "1.01" }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, { occurredOn: "2999-01-01" }),
        ),
      ),
    ).toBe("VALIDATION");
  });

  it("free, internal and non-billable projects take no new payments", async () => {
    for (const pricingModel of ["free", "internal", "non_billable"]) {
      await resetDatabase();
      await setupAccess();
      const w = await financeWorld({ pricingModel });
      expect(
        await errorCode(recordPayment(w.boss.actor, paymentInput(w.projectId))),
      ).toBe("CONFLICT");
    }
  });

  it("completed and cancelled projects still take payments; cancelled balances are kept", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    await pay(w.boss.actor, w.projectId, { amount: "300" });
    await cancelProject(pool, w.projectId);
    const s = await summary(w);
    expect(s.lifecycle).toBe("cancelled");
    expect(num(s.outstanding)).toBe(700);
    await pay(w.boss.actor, w.projectId, { amount: "100" });
    expect(num((await summary(w)).outstanding)).toBe(600);
  });

  it("archived projects are read-only", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    await completeProject(pool, w.projectId);
    await archiveProject(pool, w.projectId);
    expect(
      await errorCode(recordPayment(w.boss.actor, paymentInput(w.projectId))),
    ).toBe("CONFLICT");
    expect(await errorCode(refund(w.boss.actor, p.transactionId!))).toBe(
      "CONFLICT",
    );
  });
});

describe("refunds", () => {
  it("partial and full refunds; a fully refunded project is unpaid again", async () => {
    const w = await financeWorld({ agreedAmount: "100" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    await refund(w.boss.actor, p.transactionId!, { amount: "30" });
    let s = await summary(w);
    expect(s.settlementStatus).toBe("partially_paid");
    expect(num(s.refundedTotal)).toBe(30);
    await refund(w.boss.actor, p.transactionId!, { amount: "70" });
    s = await summary(w);
    expect(s.settlementStatus).toBe("unpaid");
    expect(s.hasRefunds).toBe(true);
  });

  it("never more than the payment, its settled amount or each fee", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "100",
      marketplaceFee: "10",
      processingFee: "3",
    });
    const id = p.transactionId!;
    expect(await errorCode(refund(w.boss.actor, id, { amount: "101" }))).toBe(
      "CONFLICT",
    );
    expect(
      await errorCode(
        refund(w.boss.actor, id, {
          amount: "50",
          marketplaceFeeReturned: "11",
        }),
      ),
    ).toBe("CONFLICT");
    await refund(w.boss.actor, id, {
      amount: "60",
      marketplaceFeeReturned: "10",
    });
    expect(await errorCode(refund(w.boss.actor, id, { amount: "41" }))).toBe(
      "CONFLICT",
    );
    expect(
      await errorCode(
        refund(w.boss.actor, id, {
          amount: "1",
          marketplaceFeeReturned: "0.01",
        }),
      ),
    ).toBe("CONFLICT");
    await refund(w.boss.actor, id, {
      amount: "40",
      processingFeeReturned: "3",
    });
  });

  it("returned fees default to 0; date never before the payment; voided payments refuse", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "100",
      marketplaceFee: "5",
      occurredOn: "2026-01-15",
    });
    const r = await refund(w.boss.actor, p.transactionId!, { amount: "10" });
    expect(num((await txRow(r.transactionId!)).marketplace_fee)).toBe(0);
    expect(
      await errorCode(
        refund(w.boss.actor, p.transactionId!, { occurredOn: "2026-01-14" }),
      ),
    ).toBe("VALIDATION");
    const q = await pay(w.boss.actor, w.projectId, { amount: "50" });
    await voidTransaction(w.boss.actor, {
      transactionId: q.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic duplicate",
    });
    expect(await errorCode(refund(w.boss.actor, q.transactionId!))).toBe(
      "CONFLICT",
    );
  });

  it("a payment with active refunds cannot be voided", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const r = await refund(w.boss.actor, p.transactionId!, { amount: "10" });
    expect(
      await errorCode(
        voidTransaction(w.boss.actor, {
          transactionId: p.transactionId!,
          expectedVersion: 1,
          reason: "x",
        }),
      ),
    ).toBe("CONFLICT");
    await voidTransaction(w.boss.actor, {
      transactionId: r.transactionId!,
      expectedVersion: 1,
      reason: "x",
    });
    await voidTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "x",
    });
  });

  it("cross-currency refunds need the debited contract amount", async () => {
    const w = await financeWorld();
    await activate(w.boss.actor, "EUR");
    const p = await pay(w.boss.actor, w.projectId, {
      currencyCode: "EUR",
      amount: "100",
      usdRate: "1.1",
      settledAmount: "108",
    });
    expect(
      await errorCode(
        refund(w.boss.actor, p.transactionId!, { usdRate: "1.1" }),
      ),
    ).toBe("VALIDATION");
    expect(
      await errorCode(
        refund(w.boss.actor, p.transactionId!, {
          amount: "50",
          usdRate: "1.1",
          settledAmount: "109",
        }),
      ),
    ).toBe("CONFLICT");
    await refund(w.boss.actor, p.transactionId!, {
      amount: "50",
      usdRate: "1.2",
      settledAmount: "54",
    });
  });
});

describe("exemptions", () => {
  it("partial and full exemptions; never above the outstanding balance; no credit", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    await pay(w.boss.actor, w.projectId, { amount: "600" });
    expect(
      await errorCode(
        recordExemption(w.boss.actor, exemptionInput(w.projectId, "401")),
      ),
    ).toBe("CONFLICT");
    await recordExemption(w.boss.actor, exemptionInput(w.projectId, "100"));
    expect((await summary(w)).settlementStatus).toBe("partially_paid");
    await recordExemption(w.boss.actor, exemptionInput(w.projectId, "300"));
    const s = await summary(w);
    expect(s.settlementStatus).toBe("exempted");
    expect(num(s.outstanding)).toBe(0);
    expect(s.credit).toBeNull();
  });

  it("needs a known, complete balance and a reason", async () => {
    const w = await financeWorld({ pricingModel: "monthly" });
    expect(
      await errorCode(
        recordExemption(w.boss.actor, exemptionInput(w.projectId, "1")),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(
        recordExemption(w.boss.actor, {
          ...exemptionInput(w.projectId, "1"),
          reason: " ",
        }),
      ),
    ).toBe("VALIDATION");
  });

  it("cancelled projects: an explicit exemption settles the rest", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    await pay(w.boss.actor, w.projectId, { amount: "200" });
    await cancelProject(pool, w.projectId);
    await recordExemption(w.boss.actor, exemptionInput(w.projectId, "800"));
    const s = await summary(w);
    expect(s.settlementStatus).toBe("exempted");
    expect(num(s.contractValue)).toBe(1000);
  });
});

describe("void and replace", () => {
  it("corrects a payment in one step, linked to the original", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const c = await correctTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic typo",
      replacement: {
        ...paymentInput(w.projectId, { amount: "120" }),
        projectId: undefined,
      },
    });
    const old = await txRow(p.transactionId!);
    expect(old.voided_at).not.toBeNull();
    expect(old.replaced_by_id).toBe(c.transactionId);
    expect(num((await summary(w)).settledTotal)).toBe(120);
    const audit = await financeAudit("finance_transaction", p.transactionId!);
    expect(audit.map((a) => a.action)).toContain("finance.transaction_voided");
  });

  it("stays possible after the project became non-billable (D18)", async () => {
    const w = await financeWorld({ agreedAmount: "1000" });
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    await changeFinancePricing(w.boss.actor, {
      projectId: w.projectId,
      expectedPricingVersion: 1,
      pricingModel: "internal",
      currencyCode: "USD",
      agreedAmount: null,
      hourlyRate: null,
    });
    const c = await correctTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic typo",
      replacement: paymentInput(w.projectId, { amount: "90" }),
    });
    expect(c.transactionId).not.toBeNull();
    expect((await txRow(p.transactionId!)).replaced_by_id).toBe(
      c.transactionId,
    );
    expect(
      await errorCode(recordPayment(w.boss.actor, paymentInput(w.projectId))),
    ).toBe("CONFLICT");
  });

  it("corrects a refund within the payment's limits, excluding the original", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const r = await refund(w.boss.actor, p.transactionId!, { amount: "90" });
    const c = await correctTransaction(w.boss.actor, {
      transactionId: r.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic amount",
      replacement: {
        ...refundInput(p.transactionId!, { amount: "95" }),
        paymentId: undefined,
      },
    });
    expect(c.transactionId).not.toBeNull();
    expect((await txRow(c.transactionId!)).refund_of_id).toBe(p.transactionId);
  });

  it("a failing replacement leaves the original untouched (rollback)", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    const before = await count();
    expect(
      await errorCode(
        correctTransaction(w.boss.actor, {
          transactionId: p.transactionId!,
          expectedVersion: 1,
          reason: "Synthetic",
          // Fails inside the transaction, after the original is locked.
          replacement: paymentInput(w.projectId, {
            currencyCode: "GBP",
            usdRate: "1.3",
            settledAmount: "100",
          }),
        }),
      ),
    ).toBe("VALIDATION");
    expect(await count()).toBe(before);
    expect((await txRow(p.transactionId!)).voided_at).toBeNull();
    expect(
      (await financeAudit("finance_transaction", p.transactionId!)).map(
        (a) => a.action,
      ),
    ).not.toContain("finance.transaction_voided");
  });

  it("refuses stale versions and second voids", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, { amount: "100" });
    expect(
      await errorCode(
        voidTransaction(w.boss.actor, {
          transactionId: p.transactionId!,
          expectedVersion: 2,
          reason: "x",
        }),
      ),
    ).toBe("CONFLICT");
    await voidTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "x",
    });
    expect(
      await errorCode(
        voidTransaction(w.boss.actor, {
          transactionId: p.transactionId!,
          expectedVersion: 2,
          reason: "x",
        }),
      ),
    ).toBe("CONFLICT");
  });
});

describe("idempotency and warnings", () => {
  it("replays the same request; refuses a reused id with other values", async () => {
    const w = await financeWorld();
    const input = paymentInput(w.projectId, { amount: "100" });
    const a = await recordPayment(w.boss.actor, input);
    const b = await recordPayment(w.boss.actor, input);
    expect(b).toMatchObject({ transactionId: a.transactionId, replayed: true });
    expect(await count()).toBe(1);
    expect(
      await errorCode(recordPayment(w.boss.actor, { ...input, amount: "101" })),
    ).toBe("CONFLICT");
  });

  it("duplicate references warn (case-insensitive, same method), never block", async () => {
    const w = await financeWorld({ agreedAmount: "10000" });
    const method = await makePaymentMethod(w.boss.actor);
    await pay(w.boss.actor, w.projectId, {
      paymentMethodId: method,
      transactionReference: "TX-1",
    });
    const input = paymentInput(w.projectId, {
      paymentMethodId: method,
      transactionReference: "tx-1",
    });
    const first = await recordPayment(w.boss.actor, input);
    expect(first.warnings).toEqual(["duplicate_reference"]);
    const done = await recordPayment(w.boss.actor, {
      ...input,
      confirmationToken: first.confirmationToken,
    });
    expect(done.transactionId).not.toBeNull();
  });
});

describe("reads", () => {
  it("lists newest first without voided rows by default; details carry refunds", async () => {
    const w = await financeWorld();
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "100",
      occurredOn: "2026-01-01",
    });
    await pay(w.boss.actor, w.projectId, {
      amount: "50",
      occurredOn: "2026-01-05",
    });
    await refund(w.boss.actor, p.transactionId!, { amount: "5" });
    const list = await listTransactions(w.boss.actor, {
      projectId: w.projectId,
    });
    expect(list.rows.map((r) => r.kind)).toEqual([
      "refund",
      "payment",
      "payment",
    ]);
    const d = await getTransaction(w.boss.actor, {
      transactionId: p.transactionId,
    });
    expect(d.refunds).toHaveLength(1);
  });
});
