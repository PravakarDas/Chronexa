// Fee rules (FN5): precedence (task > project > marketplace/method >
// global, then the latest effective date), basis, manual correction,
// snapshots that rule changes never touch, task allocation and fees in
// another currency. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { FULL } from "../../projects/tests/helpers";
import { insertTask } from "../../tasks/tests/helpers";
import {
  createFeeRule,
  deactivateFeeRule,
  listFeeRules,
  previewFees,
} from "../fee-service";
import { recordPayment } from "../ledger-service";
import {
  FIN_ALL,
  FIN_FIELDS_EDIT,
  type FinanceWorld,
  activate,
  employeeWith,
  financeWorld,
  makeMarketplace,
  makePaymentMethod,
  num,
  pay,
  paymentInput,
  txRow,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

interface RuleOpts {
  kind?: "marketplace" | "processing";
  marketplaceId?: string | null;
  paymentMethodId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  basis?: "gross" | "after_marketplace_fee";
  percent?: string | null;
  fixedAmount?: string | null;
  fixedCurrency?: string | null;
  effectiveFrom?: string;
}

const rule = (w: FinanceWorld, o: RuleOpts) =>
  createFeeRule(w.boss.actor, {
    kind: o.kind ?? "processing",
    marketplaceId: o.marketplaceId ?? null,
    paymentMethodId: o.paymentMethodId ?? null,
    projectId: o.projectId ?? null,
    taskId: o.taskId ?? null,
    basis: o.basis ?? "gross",
    percent: o.percent ?? null,
    fixedAmount: o.fixedAmount ?? null,
    fixedCurrency: o.fixedCurrency ?? null,
    effectiveFrom: o.effectiveFrom ?? "2026-01-01",
  });

async function fees(id: string) {
  const r = await txRow(id);
  return {
    m: num(r.marketplace_fee),
    p: num(r.processing_fee),
    mCalc: num(r.marketplace_fee_calculated),
    pCalc: num(r.processing_fee_calculated),
    mRule: r.marketplace_fee_rule_id as string | null,
    pRule: r.processing_fee_rule_id as string | null,
  };
}

describe("fee resolution", () => {
  it("precedence: task > project > method > global; latest effective date", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    const method = await makePaymentMethod(w.boss.actor);
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    const global = await rule(w, { percent: "1" });
    const byMethod = await rule(w, { paymentMethodId: method, percent: "2" });
    const byMethodLater = await rule(w, {
      paymentMethodId: method,
      percent: "2.5",
      effectiveFrom: "2026-03-01",
    });
    const byProject = await rule(w, { projectId: w.projectId, percent: "3" });
    const byTask = await rule(w, {
      projectId: w.projectId,
      taskId: task,
      percent: "4",
    });

    const at = async (o: Parameters<typeof pay>[2]) =>
      fees(
        (
          await pay(w.boss.actor, w.projectId, {
            amount: "1000",
            paymentMethodId: method,
            ...o,
          })
        ).transactionId!,
      );

    expect((await at({ taskId: task })).pRule).toBe(byTask.feeRuleId);
    expect((await at({})).pRule).toBe(byProject.feeRuleId);
    await deactivateFeeRule(w.boss.actor, {
      feeRuleId: byProject.feeRuleId,
      expectedVersion: 1,
    });
    expect(await at({ occurredOn: "2026-02-15" })).toMatchObject({
      pRule: byMethod.feeRuleId,
      p: 20,
    });
    expect(await at({ occurredOn: "2026-03-15" })).toMatchObject({
      pRule: byMethodLater.feeRuleId,
      p: 25,
    });
    const other = await makePaymentMethod(w.boss.actor, "Synthetic Card");
    expect(await at({ paymentMethodId: other })).toMatchObject({
      pRule: global.feeRuleId,
      p: 10,
    });
    // No method on the payment: no processing rule applies.
    expect(await at({ paymentMethodId: null })).toMatchObject({
      pRule: null,
      p: 0,
    });
  });

  it("marketplace fee on gross; processing fee after the actual marketplace fee", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    const market = await makeMarketplace(w.boss.actor);
    const method = await makePaymentMethod(w.boss.actor);
    await rule(w, {
      kind: "marketplace",
      marketplaceId: market,
      percent: "10",
    });
    await rule(w, {
      paymentMethodId: method,
      basis: "after_marketplace_fee",
      percent: "3",
    });
    const a = await pay(w.boss.actor, w.projectId, {
      amount: "1000",
      marketplaceId: market,
      paymentMethodId: method,
    });
    expect(await fees(a.transactionId!)).toMatchObject({
      m: 100,
      p: 27,
      mCalc: 100,
      pCalc: 27,
    });
    // Corrected marketplace fee: the processing basis uses the actual one.
    const b = await pay(w.boss.actor, w.projectId, {
      amount: "1000",
      marketplaceId: market,
      paymentMethodId: method,
      marketplaceFee: "200",
    });
    expect(await fees(b.transactionId!)).toMatchObject({
      m: 200,
      mCalc: 100,
      p: 24,
      pCalc: 24,
    });
  });

  it("manual corrections are stored next to the calculated amount", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    const method = await makePaymentMethod(w.boss.actor);
    await rule(w, {
      paymentMethodId: method,
      percent: "2.9",
      fixedAmount: "0.30",
      fixedCurrency: "USD",
    });
    const r = await pay(w.boss.actor, w.projectId, {
      amount: "100",
      paymentMethodId: method,
      processingFee: "3.5",
    });
    expect(await fees(r.transactionId!)).toMatchObject({ p: 3.5, pCalc: 3.2 });
  });

  it("rule changes never recalculate recorded fees", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    const method = await makePaymentMethod(w.boss.actor);
    const r1 = await rule(w, { paymentMethodId: method, percent: "2" });
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "1000",
      paymentMethodId: method,
    });
    await deactivateFeeRule(w.boss.actor, {
      feeRuleId: r1.feeRuleId,
      expectedVersion: 1,
    });
    await rule(w, { paymentMethodId: method, percent: "5" });
    expect(await fees(p.transactionId!)).toMatchObject({
      p: 20,
      pRule: r1.feeRuleId,
    });
  });

  it("a fixed fee in another currency must be entered manually", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    const method = await makePaymentMethod(w.boss.actor);
    await activate(w.boss.actor, "EUR");
    await rule(w, {
      paymentMethodId: method,
      fixedAmount: "1",
      fixedCurrency: "EUR",
    });
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, { paymentMethodId: method }),
        ),
      ),
    ).toBe("VALIDATION");
    const r = await pay(w.boss.actor, w.projectId, {
      paymentMethodId: method,
      processingFee: "1.10",
    });
    expect(await fees(r.transactionId!)).toMatchObject({ p: 1.1, pCalc: null });
  });

  it("fees never exceed the amount", async () => {
    const w = await financeWorld();
    expect(
      await errorCode(
        recordPayment(
          w.boss.actor,
          paymentInput(w.projectId, {
            amount: "10",
            marketplaceFee: "6",
            processingFee: "5",
          }),
        ),
      ),
    ).toBe("VALIDATION");
  });
});

describe("rule management", () => {
  it("validates kinds, bases and values", async () => {
    const w = await financeWorld();
    const market = await makeMarketplace(w.boss.actor);
    expect(
      await errorCode(
        rule(w, {
          kind: "marketplace",
          marketplaceId: market,
          basis: "after_marketplace_fee",
          percent: "1",
        }),
      ),
    ).toBe("VALIDATION");
    expect(await errorCode(rule(w, { percent: null }))).toBe("VALIDATION");
    expect(await errorCode(rule(w, { percent: "101" }))).toBe("VALIDATION");
    expect(await errorCode(rule(w, { fixedAmount: "1" }))).toBe("VALIDATION");
    expect(
      await errorCode(
        rule(w, { kind: "processing", marketplaceId: market, percent: "1" }),
      ),
    ).toBe("VALIDATION");
  });

  it("refuses an identical active rule", async () => {
    const w = await financeWorld();
    await rule(w, { percent: "1" });
    expect(await errorCode(rule(w, { percent: "2" }))).toBe("CONFLICT");
  });

  it("previews fees without writing", async () => {
    const w = await financeWorld();
    const method = await makePaymentMethod(w.boss.actor);
    await rule(w, { paymentMethodId: method, percent: "2" });
    const p = await previewFees(w.boss.actor, {
      projectId: w.projectId,
      taskId: null,
      occurredOn: "2026-02-01",
      currencyCode: "USD",
      amount: "500",
      marketplaceId: null,
      paymentMethodId: method,
    });
    expect(num(p.processingFeeCalculated as string)).toBe(10);
    expect(
      (await pool.query("select count(*)::int n from finance_transaction"))
        .rows[0].n,
    ).toBe(0);
  });

  it("the preview takes the processing fee after the marketplace fee that was entered", async () => {
    const w = await financeWorld({ agreedAmount: "100000" });
    // A rule applies only to a payment that names a marketplace or method.
    const marketplaceId = await makeMarketplace(w.boss.actor);
    const paymentMethodId = await makePaymentMethod(w.boss.actor);
    await rule(w, { kind: "marketplace", marketplaceId, percent: "10" });
    await rule(w, {
      paymentMethodId,
      percent: "10",
      basis: "after_marketplace_fee",
    });
    const preview = async (marketplaceFee: string | null) => {
      const p = await previewFees(w.boss.actor, {
        projectId: w.projectId,
        taskId: null,
        occurredOn: "2026-02-01",
        currencyCode: "USD",
        amount: "500",
        marketplaceId,
        paymentMethodId,
        marketplaceFee,
      });
      return num(p.processingFeeCalculated as string);
    };
    expect(await preview(null)).toBe(45);
    expect(await preview("100")).toBe(40);
    expect(await preview("0")).toBe(50);
    // Recording gives the same fees as the preview.
    for (const marketplaceFee of [null, "100", "0"]) {
      const r = await pay(w.boss.actor, w.projectId, {
        occurredOn: "2026-02-01",
        amount: "500",
        marketplaceId,
        paymentMethodId,
        marketplaceFee,
      });
      expect(await fees(r.transactionId!)).toMatchObject({
        m: Number(marketplaceFee ?? "50"),
        mCalc: 50,
        p: await preview(marketplaceFee),
      });
    }
  });

  it("an unknown marketplace fee leaves the processing fee after it unknown, not calculated on the gross", async () => {
    const w = await financeWorld();
    await activate(w.boss.actor, "EUR");
    const marketplaceId = await makeMarketplace(w.boss.actor);
    const paymentMethodId = await makePaymentMethod(w.boss.actor);
    await rule(w, {
      kind: "marketplace",
      marketplaceId,
      fixedAmount: "1",
      fixedCurrency: "EUR",
    });
    await rule(w, {
      paymentMethodId,
      percent: "10",
      basis: "after_marketplace_fee",
    });
    const preview = (marketplaceFee: string | null) =>
      previewFees(w.boss.actor, {
        projectId: w.projectId,
        taskId: null,
        occurredOn: "2026-02-01",
        currencyCode: "USD",
        amount: "500",
        marketplaceId,
        paymentMethodId,
        marketplaceFee,
      });
    expect(await preview(null)).toMatchObject({
      marketplaceFeeCalculated: null,
      processingFeeCalculated: null,
    });
    expect(num((await preview("100")).processingFeeCalculated as string)).toBe(
      40,
    );
  });

  it("the preview refuses a task the actor cannot see", async () => {
    const w = await financeWorld();
    const task = await insertTask(pool, w.projectId, w.boss.user.id);
    const noTasks = await employeeWith(
      [...FULL, ...FIN_ALL, ...FIN_FIELDS_EDIT],
      "No Tasks",
    );
    const input = {
      projectId: w.projectId,
      taskId: task,
      occurredOn: "2026-02-01",
      currencyCode: "USD",
      amount: "500",
      marketplaceId: null,
      paymentMethodId: null,
    };
    expect(await errorCode(previewFees(w.boss.actor, input))).toBe("OK");
    expect(await errorCode(previewFees(noTasks.actor, input))).toBe(
      "NOT_FOUND",
    );
  });

  it("lists global rules and project rules in scope", async () => {
    const w = await financeWorld();
    await rule(w, { percent: "1" });
    await rule(w, { projectId: w.projectId, percent: "2" });
    expect(await listFeeRules(w.boss.actor)).toHaveLength(2);
  });
});
