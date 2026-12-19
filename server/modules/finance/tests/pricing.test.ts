// Pricing extensions and contract valuation (FN4): Projects pricing bypass
// prevention, currency changes, rate periods, monthly billing months, task
// prices and roll-ups with hidden tasks, explicit zero vs missing.
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { actorOf, errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { setProjectPricing } from "../../projects/pricing-service";
import { cancelTask, insertTask, joinTeam } from "../../tasks/tests/helpers";
import { tasksAt } from "../../tasks/tests/service-helpers";
import { daysAgo, recordTime } from "../../timesheets/tests/helpers";
import { voidTransaction } from "../ledger-service";
import {
  addRatePeriod,
  changeFinancePricing,
  setProjectFinanceSettings,
  setTaskPrice,
  voidRatePeriod,
} from "../pricing-service";
import { projectFinanceSummary } from "../valuation-service";
import {
  FIN_ALL,
  FIN_FIELDS_EDIT,
  type FinanceWorld,
  activate,
  employeeWith,
  enableFinance,
  financeAudit,
  financeWorld,
  makeProject,
  pay,
  txRow,
} from "./helpers";
import { FULL } from "../../projects/tests/helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const summary = (w: FinanceWorld, actor = w.boss.actor) =>
  projectFinanceSummary(actor, { projectId: w.projectId });

async function pricingVersion(projectId: string): Promise<number> {
  const { rows } = await pool.query(
    "select version from project_pricing where project_id = $1",
    [projectId],
  );
  return rows[0].version;
}

describe("Projects pricing edits after financial records", () => {
  it("Projects can edit pricing until the first financial record", async () => {
    const w = await financeWorld();
    const v = await pricingVersion(w.projectId);
    await setProjectPricing(w.boss.actor, {
      projectId: w.projectId,
      expectedPricingVersion: v,
      pricingModel: "fixed",
      currencyCode: "USD",
      agreedAmount: "1500",
      hourlyRate: null,
    });
    await pay(w.boss.actor, w.projectId, { amount: "100" });
    expect(
      await errorCode(
        setProjectPricing(w.boss.actor, {
          projectId: w.projectId,
          expectedPricingVersion: v + 1,
          pricingModel: "fixed",
          currencyCode: "USD",
          agreedAmount: "2000",
          hourlyRate: null,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("disabling Finance does not open a way around the guard; the refusal is neutral", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, { amount: "100" });
    await enableFinance(false);
    const boss = await actorOf(w.boss.user.id);
    const edit = setProjectPricing(boss, {
      projectId: w.projectId,
      expectedPricingVersion: await pricingVersion(w.projectId),
      pricingModel: "fixed",
      currencyCode: "USD",
      agreedAmount: "2000",
      hourlyRate: null,
    });
    await expect(edit).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.not.stringMatching(/financ|record|payment/i),
    });
  });

  it("Finance changes it (versioned, audited); history is never recalculated", async () => {
    const w = await financeWorld();
    await pay(w.boss.actor, w.projectId, { amount: "100" });
    await changeFinancePricing(w.boss.actor, {
      projectId: w.projectId,
      expectedPricingVersion: await pricingVersion(w.projectId),
      pricingModel: "fixed",
      currencyCode: "USD",
      agreedAmount: "2000",
      hourlyRate: null,
    });
    const s = await summary(w);
    expect(Number(s.amountDue)).toBe(2000);
    expect(Number(s.settledTotal)).toBe(100);
  });

  it("the contract currency cannot change while records use another one", async () => {
    const w = await financeWorld();
    await activate(w.boss.actor, "EUR");
    await pay(w.boss.actor, w.projectId, { amount: "100" });
    expect(
      await errorCode(
        changeFinancePricing(w.boss.actor, {
          projectId: w.projectId,
          expectedPricingVersion: await pricingVersion(w.projectId),
          pricingModel: "fixed",
          currencyCode: "EUR",
          agreedAmount: "1000",
          hourlyRate: null,
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("Finance pricing needs Projects pricing Edit and Finance revenue Edit", async () => {
    const w = await financeWorld();
    const noProjectPricing = await employeeWith(
      [
        ...FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
        ...FIN_ALL,
        ...FIN_FIELDS_EDIT,
      ],
      "No Pricing",
    );
    const noRevenue = await employeeWith(
      [...FULL, ...FIN_ALL, ["finance.fields.fees.edit", null]],
      "No Revenue",
    );
    for (const a of [noProjectPricing.actor, noRevenue.actor]) {
      expect(
        await errorCode(
          changeFinancePricing(a, {
            projectId: w.projectId,
            expectedPricingVersion: await pricingVersion(w.projectId),
            pricingModel: "fixed",
            currencyCode: "USD",
            agreedAmount: "10",
            hourlyRate: null,
          }),
        ),
      ).toBe("FIELD_FORBIDDEN");
    }
  });
});

describe("hourly projects", () => {
  it("billable minutes × the rate on each work date; rate periods never rewrite earlier dates", async () => {
    const w = await financeWorld({ pricingModel: "hourly", hourlyRate: "60" });
    await recordTime(w.boss.actor, w.projectId, {
      workDate: daysAgo(20),
      minutes: 90,
      billable: 60,
    });
    await recordTime(w.boss.actor, w.projectId, {
      workDate: daysAgo(2),
      minutes: 30,
      billable: 30,
    });
    expect(Number((await summary(w)).amountDue)).toBe(60 + 30);
    const { ratePeriodId } = await addRatePeriod(w.boss.actor, {
      projectId: w.projectId,
      rateKind: "hourly_rate",
      effectiveFrom: daysAgo(10),
      amount: "100",
    });
    // The older entry keeps 60/h; the newer one uses 100/h.
    expect(Number((await summary(w)).amountDue)).toBe(60 + 50);
    await voidRatePeriod(w.boss.actor, {
      ratePeriodId,
      expectedVersion: 1,
      reason: "Synthetic typo",
    });
    expect(Number((await summary(w)).amountDue)).toBe(90);
  });

  it("rate kind must match the model", async () => {
    const w = await financeWorld({ pricingModel: "hourly" });
    expect(
      await errorCode(
        addRatePeriod(w.boss.actor, {
          projectId: w.projectId,
          rateKind: "monthly_amount",
          effectiveFrom: "2026-02-01",
          amount: "100",
        }),
      ),
    ).not.toBe("OK");
  });

  it("without billing Read the amount due is incomplete, never zero", async () => {
    const w = await financeWorld({ pricingModel: "hourly" });
    await recordTime(w.boss.actor, w.projectId, { minutes: 60, billable: 60 });
    const viewer = await employeeWith(
      [
        ...FULL,
        ["timesheets.view", "all"],
        ["tasks.view", "all"],
        ...FIN_ALL,
        ...FIN_FIELDS_EDIT,
      ],
      "No Billing",
    );
    const s = await summary(w, viewer.actor);
    expect(s.complete).toBe(false);
    expect(s.amountDue).toBeNull();
    expect(s.reasons).toContain("time_restricted");
    expect(s.settlementStatus).toBe("not_set");
  });
});

describe("monthly projects", () => {
  it("needs a start month; counts inclusive months; an end month caps it", async () => {
    const w = await financeWorld({
      pricingModel: "monthly",
      agreedAmount: "500",
    });
    let s = await summary(w);
    expect(s.reasons).toContain("billing_months_not_set");
    expect(s.amountDue).toBeNull();
    await setProjectFinanceSettings(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billingStartMonth: "2026-01",
      billingEndMonth: "2026-03",
      contractUsdRate: null,
    });
    s = await summary(w);
    expect(s.billedMonths).toBe(3);
    expect(Number(s.amountDue)).toBe(1500);
  });

  it("refuses an end month before the start month", async () => {
    const w = await financeWorld({ pricingModel: "monthly" });
    expect(
      await errorCode(
        setProjectFinanceSettings(w.boss.actor, {
          projectId: w.projectId,
          expectedVersion: null,
          billingStartMonth: "2026-03",
          billingEndMonth: "2026-01",
          contractUsdRate: null,
        }),
      ),
    ).toBe("VALIDATION");
  });

  it("a monthly amount changes on the first of a month only", async () => {
    const w = await financeWorld({ pricingModel: "monthly" });
    expect(
      await errorCode(
        addRatePeriod(w.boss.actor, {
          projectId: w.projectId,
          rateKind: "monthly_amount",
          effectiveFrom: "2026-02-15",
          amount: "600",
        }),
      ),
    ).toBe("VALIDATION");
  });
});

describe("task-based projects", () => {
  async function taskWorld() {
    const w = await financeWorld({ pricingModel: "task_based" });
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    const other = await insertTask(pool, w.projectId, w.boss.user.id);
    return { ...w, parent, child, other };
  }

  it("missing prices make the total partial; explicit zero completes it", async () => {
    const w = await taskWorld();
    await setTaskPrice(w.boss.actor, {
      taskId: w.child,
      expectedVersion: null,
      amount: "300",
    });
    let s = await summary(w);
    expect(s.complete).toBe(false);
    expect(s.reasons).toContain("task_price_missing");
    await setTaskPrice(w.boss.actor, {
      taskId: w.other,
      expectedVersion: null,
      amount: "0",
    });
    s = await summary(w);
    expect(s.complete).toBe(true);
    expect(Number(s.contractValue)).toBe(300);
  });

  it("an explicit parent price wins over its subtasks", async () => {
    const w = await taskWorld();
    await setTaskPrice(w.boss.actor, {
      taskId: w.child,
      expectedVersion: null,
      amount: "300",
    });
    await setTaskPrice(w.boss.actor, {
      taskId: w.parent,
      expectedVersion: null,
      amount: "1000",
    });
    await setTaskPrice(w.boss.actor, {
      taskId: w.other,
      expectedVersion: null,
      amount: "50",
    });
    expect(Number((await summary(w)).contractValue)).toBe(1050);
  });

  // A cancelled parent with priced subtasks is covered in calc.test.ts.
  it("a cancelled task's own price is excluded and it is not missing", async () => {
    const w = await taskWorld();
    await setTaskPrice(w.boss.actor, {
      taskId: w.parent,
      expectedVersion: null,
      amount: "1000",
    });
    await setTaskPrice(w.boss.actor, {
      taskId: w.other,
      expectedVersion: null,
      amount: "50",
    });
    await cancelTask(pool, w.other);
    const s = await summary(w);
    expect(s.complete).toBe(true);
    expect(Number(s.contractValue)).toBe(1000);
  });

  it("hidden tasks are never revealed and never make a partial total complete", async () => {
    const w = await taskWorld();
    for (const id of [w.parent, w.child, w.other]) {
      await setTaskPrice(w.boss.actor, {
        taskId: id,
        expectedVersion: null,
        amount: "10",
      });
    }
    const member = await employeeWith(
      [
        ["projects.view", "assigned"],
        ["projects.fields.pricing.read", null],
        ...tasksAt("assigned"),
        ...FIN_ALL,
        ...FIN_FIELDS_EDIT,
      ],
      "Assigned Member",
    );
    await joinTeam(pool, w.projectId, member.user.id);
    const s = await summary(w, member.actor);
    expect(s.complete).toBe(false);
    expect(s.reasons).toContain("tasks_restricted");
    expect(JSON.stringify(s)).not.toContain(w.parent);
  });

  it("task prices only on task-based projects; null clears the price", async () => {
    const fixed = await financeWorld();
    const t = await insertTask(pool, fixed.projectId, fixed.boss.user.id);
    expect(
      await errorCode(
        setTaskPrice(fixed.boss.actor, {
          taskId: t,
          expectedVersion: null,
          amount: "5",
        }),
      ),
    ).toBe("CONFLICT");
    const w = await taskWorld();
    const { version } = await setTaskPrice(w.boss.actor, {
      taskId: w.other,
      expectedVersion: null,
      amount: "5",
    });
    await setTaskPrice(w.boss.actor, {
      taskId: w.other,
      expectedVersion: version,
      amount: null,
    });
    const { rows } = await pool.query(
      "select amount from task_price where task_id = $1",
      [w.other],
    );
    expect(rows[0].amount).toBeNull();
  });
});

describe("contract valuation", () => {
  it("non-USD contract: valued at the contract rate; cash at each transaction's rate", async () => {
    const w = await financeWorld({ currencyCode: "EUR", agreedAmount: "1000" });
    let s = await summary(w);
    expect(s.reasons).toContain("contract_rate_missing");
    expect(s.contractValueUsd).toBeNull();
    await setProjectFinanceSettings(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billingStartMonth: null,
      billingEndMonth: null,
      contractUsdRate: "1.1",
      contractCurrency: "EUR",
    });
    await pay(w.boss.actor, w.projectId, {
      currencyCode: "EUR",
      amount: "100",
      usdRate: "1.2",
    });
    s = await summary(w);
    expect(Number(s.contractValueUsd)).toBe(1100);
    expect(Number(s.grossUsd)).toBe(120);
    // 120 cash vs 100 EUR at the contract rate (110): a comparison only.
    expect(Number(s.fxComparisonUsd)).toBe(10);
  });

  const saveRate = (
    w: FinanceWorld,
    contractUsdRate: string,
    contractCurrency: string | null,
    o: { projectId?: string; expectedVersion?: number | null } = {},
  ) =>
    setProjectFinanceSettings(w.boss.actor, {
      projectId: w.projectId,
      expectedVersion: null,
      billingStartMonth: null,
      billingEndMonth: null,
      contractUsdRate,
      contractCurrency,
      ...o,
    });
  const fixed = async (
    w: FinanceWorld,
    currencyCode: string,
    agreedAmount = "1000",
  ) => ({
    projectId: w.projectId,
    expectedPricingVersion: await pricingVersion(w.projectId),
    pricingModel: "fixed",
    currencyCode,
    agreedAmount,
    hourlyRate: null,
  });
  const savedRate = async (w: FinanceWorld) =>
    (
      await pool.query<{ rate: string | null; version: number }>(
        "select contract_usd_rate as rate, version from project_finance where project_id = $1",
        [w.projectId],
      )
    ).rows[0];

  it("a contract rate needs pricing and the currency it was entered for", async () => {
    const w = await financeWorld({ currencyCode: "EUR" });
    const bare = await makeProject(w.boss.actor);
    expect(
      await errorCode(saveRate(w, "1.1", "EUR", { projectId: bare.projectId })),
    ).toBe("VALIDATION");
    // A form opened before the currency changed, or that does not say.
    for (const other of ["GBP", null])
      expect(await errorCode(saveRate(w, "1.1", other))).toBe("CONFLICT");
    expect(await errorCode(saveRate(w, "1.1", "EUR"))).toBe("OK");
  });

  it.each(["Finance", "Projects"])(
    "a new contract currency set in %s clears the rate; the valuation waits for a new one",
    async (where) => {
      const w = await financeWorld({ currencyCode: "EUR" });
      await activate(w.boss.actor, "GBP");
      await saveRate(w, "1.1", "EUR");
      const change =
        where === "Finance" ? changeFinancePricing : setProjectPricing;

      // Another amount in the same currency keeps the rate.
      await change(w.boss.actor, await fixed(w, "EUR", "2000"));
      expect(Number((await savedRate(w)).rate)).toBe(1.1);

      const before = (await savedRate(w)).version;
      await change(w.boss.actor, await fixed(w, "GBP"));
      const saved = await savedRate(w);
      expect(saved.rate).toBeNull();
      const s = await summary(w);
      expect(s.contractValueUsd).toBeNull();
      expect(s.reasons).toContain("contract_rate_missing");
      const log = await financeAudit("project_finance", w.projectId);
      expect(log.at(-1)).toMatchObject({
        action: "finance.settings_updated",
        after: { contractUsdRate: null },
      });
      expect(Number(log.at(-1)!.before!.contractUsdRate)).toBe(1.1);
      // The project's own event says nothing about a Finance rate.
      expect(
        JSON.stringify(await financeAudit("project", w.projectId)),
      ).not.toMatch(/rateCleared|contractUsdRate/i);

      // A settings form opened before the change is refused.
      expect(
        await errorCode(saveRate(w, "1.1", "EUR", { expectedVersion: before })),
      ).toBe("CONFLICT");
      await saveRate(w, "1.3", "GBP", { expectedVersion: saved.version });
      expect(Number((await summary(w)).contractValueUsd)).toBe(1300);
    },
  );

  it("a currency changed while Finance is disabled leaves no old rate when it is enabled again", async () => {
    const w = await financeWorld({ currencyCode: "EUR" });
    await saveRate(w, "1.1", "EUR");
    await enableFinance(false);
    const off = await actorOf(w.boss.user.id);
    await setProjectPricing(off, await fixed(w, "GBP"));
    // Back to the first currency: still nothing to reuse.
    await setProjectPricing(off, await fixed(w, "EUR"));
    await enableFinance(true);
    const s = await summary(w, await actorOf(w.boss.user.id));
    expect(s.contractUsdRate).toBeNull();
    expect(s.contractValueUsd).toBeNull();
    expect(s.reasons).toContain("contract_rate_missing");
  });

  it("clearing the rate opens no way around the Finance guard, also with only voided records", async () => {
    const w = await financeWorld({ currencyCode: "EUR" });
    await activate(w.boss.actor, "GBP");
    await saveRate(w, "1.1", "EUR");
    const p = await pay(w.boss.actor, w.projectId, {
      currencyCode: "EUR",
      amount: "100",
      usdRate: "1.2",
    });
    await voidTransaction(w.boss.actor, {
      transactionId: p.transactionId!,
      expectedVersion: 1,
      reason: "Synthetic mistake",
    });
    expect(
      await errorCode(setProjectPricing(w.boss.actor, await fixed(w, "GBP"))),
    ).toBe("FORBIDDEN");
    expect(Number((await savedRate(w)).rate)).toBe(1.1);
    // Through Finance it is allowed; the voided record keeps its values.
    await changeFinancePricing(w.boss.actor, await fixed(w, "GBP"));
    expect((await savedRate(w)).rate).toBeNull();
    expect(await txRow(p.transactionId!)).toMatchObject({
      contract_currency: "EUR",
      currency_code: "EUR",
    });
    expect(Number((await txRow(p.transactionId!)).usd_rate)).toBe(1.2);
  });

  it("free, internal and non-billable projects are not billable", async () => {
    const w = await financeWorld({ pricingModel: "free" });
    const s = await summary(w);
    expect(s.billable).toBe(false);
    expect(s.settlementStatus).toBe("not_billable");
  });
});
