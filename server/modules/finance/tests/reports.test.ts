// Finance reports (FN7): formulas, dates, grouping, completeness, task
// roll-ups, outstanding and cancelled projects, contract values, and what
// each permission shows or hides. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { addDays, companyToday } from "@/lib/company-time";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { releaseConnections } from "@/test/locks";
import { setProjectPricing } from "../../projects/pricing-service";
import { FULL } from "../../projects/tests/helpers";
import {
  cancelProject,
  completeProject,
  insertTask,
} from "../../tasks/tests/helpers";
import { TASKS_ALL, blob } from "../../tasks/tests/service-helpers";
import { TIME_ALL } from "../../timesheets/tests/helpers";
import { syncCosts } from "../cost-service";
import { setTaskPrice } from "../pricing-service";
import {
  cashReport,
  contractReport,
  employeeCostReport,
  projectReport,
  taskReport,
} from "../report-service";
import { projectFinanceSummary } from "../valuation-service";
import {
  FIN_ALL,
  FIN_BOSS,
  FIN_FIELDS_EDIT,
  type FinanceWorld,
  addSalary,
  employeeWith,
  fieldRead,
  financeAt,
  financeWorld,
  makeMarketplace,
  makePaymentMethod,
  makeProject,
  num,
  onTeam,
  pay,
  refund,
  timeOf,
  worker,
} from "./helpers";

beforeEach(async () => {
  await resetDatabase();
  await setupAccess();
});
afterEach(async () => {
  await releaseConnections();
});

const Q1 = { from: "2026-01-01", to: "2026-03-31" };

const sync = (w: FinanceWorld) =>
  syncCosts(w.boss.actor, { projectId: w.projectId });

/** A 1,000 USD project: 600 paid with fees 60 + 20, 100 refunded with a
 * fee of 10 returned, and 6.25 USD of costs in March. */
async function profitWorld() {
  const w = await financeWorld({ agreedAmount: "1000" });
  const dev = await worker(w);
  await addSalary(w.boss.actor, dev);
  const p = await pay(w.boss.actor, w.projectId, {
    amount: "600",
    marketplaceFee: "60",
    processingFee: "20",
  });
  await refund(w.boss.actor, p.transactionId!, {
    amount: "100",
    marketplaceFeeReturned: "10",
    occurredOn: "2026-02-10",
  });
  const entry = await timeOf(w, dev);
  await sync(w);
  return { ...w, dev, entry };
}

/** A second project of the boss, priced at `amount` USD. */
async function pricedProject(w: FinanceWorld, amount: string) {
  const p = await makeProject(w.boss.actor);
  await setProjectPricing(w.boss.actor, {
    projectId: p.projectId,
    expectedPricingVersion: null,
    pricingModel: "fixed",
    currencyCode: "USD",
    agreedAmount: amount,
    hourlyRate: null,
  });
  return p;
}

const without = (...keys: string[]) =>
  FIN_BOSS.filter(([k]) => !keys.includes(k));

describe("project report", () => {
  it("keeps contract, cash, fees, costs and profit apart", async () => {
    const w = await profitWorld();
    const [r] = (await projectReport(w.boss.actor, {})).rows;
    expect({
      contract: num(r.contractValue),
      gross: num(r.grossUsd),
      refunds: num(r.refundsUsd),
      net: num(r.netUsd),
      market: num(r.marketplaceFeesUsd),
      processing: num(r.processingFeesUsd),
      outstanding: num(r.outstanding),
      cost: num(r.labourCostUsd),
      profit: num(r.cashProfitUsd),
      margin: num(r.cashMarginPercent),
      contractMinusCosts: num(r.contractMinusCostsUsd),
    }).toEqual({
      contract: 1000,
      gross: 600,
      refunds: 100,
      net: 500,
      market: 50,
      processing: 20,
      outstanding: 500,
      cost: 6.25,
      // 500 − 50 − 20 − 6.25
      profit: 423.75,
      margin: 84.75,
      contractMinusCosts: 993.75,
    });
    expect(r).toMatchObject({ costsComplete: true, profitComplete: true });
  });

  it("time without a current cost leaves no cost and no profit", async () => {
    const w = await profitWorld();
    await timeOf(w, w.dev, { minutes: 30 });
    let [r] = (await projectReport(w.boss.actor, {})).rows;
    expect(r).toMatchObject({
      labourCostUsd: null,
      costReasons: ["cost_missing"],
      cashProfitUsd: null,
      cashMarginPercent: null,
      contractMinusCostsUsd: null,
      profitComplete: false,
      // Revenue has its own completeness.
      complete: true,
    });
    await sync(w);
    await pool.query(
      `update time_entry set description = 'Synthetic', version = version + 1 where id = $1`,
      [w.entry],
    );
    [r] = (await projectReport(w.boss.actor, {})).rows;
    expect(r.costReasons).toEqual(["cost_stale"]);
    const other = await worker(w, "Unpaid");
    await timeOf(w, other);
    await sync(w);
    [r] = (await projectReport(w.boss.actor, {})).rows;
    expect(r.costReasons).toEqual(["cost_unknown"]);
  });

  it("filters outstanding and overpaid balances; unknown ones are only announced", async () => {
    const w = await financeWorld({ agreedAmount: "100" });
    const over = await pricedProject(w, "50");
    await pay(w.boss.actor, over.projectId, { amount: "80" });
    const paid = await pricedProject(w, "70");
    await pay(w.boss.actor, paid.projectId, { amount: "70" });
    const list = async (balance: string) => {
      const r = await projectReport(w.boss.actor, { balance });
      return { ids: r.rows.map((p) => p.projectId), u: r.undetermined };
    };
    expect(await list("outstanding")).toEqual({ ids: [w.projectId], u: false });
    expect(await list("overpaid")).toEqual({ ids: [over.projectId], u: false });
    await makeProject(w.boss.actor); // no pricing
    expect((await list("outstanding")).u).toBe(true);
  });

  it("pages by project code", async () => {
    const w = await financeWorld();
    for (let i = 0; i < 25; i += 1) {
      await makeProject(w.boss.actor, { clientId: w.clientId });
    }
    const first = await projectReport(w.boss.actor, {});
    expect(first.rows).toHaveLength(25);
    const second = await projectReport(w.boss.actor, {
      after: first.nextAfter,
    });
    expect(second.rows).toHaveLength(1);
    expect(second.nextAfter).toBeNull();
  });

  it("cancelled projects keep their balance; non-billable ones have costs but no contract value", async () => {
    const w = await profitWorld();
    await cancelProject(pool, w.projectId);
    const [c] = (
      await projectReport(w.boss.actor, { statusCategory: "cancelled" })
    ).rows;
    expect(num(c.outstanding)).toBe(500);

    const free = await financeWorldProject(w, "internal");
    await timeOf({ ...w, projectId: free }, w.dev);
    await syncCosts(w.boss.actor, { projectId: free });
    const [f] = (await projectReport(w.boss.actor, { projectId: free })).rows;
    expect(f).toMatchObject({
      billable: false,
      settlementStatus: "not_billable",
      contractMinusCostsUsd: null,
      cashMarginPercent: null,
    });
    expect(num(f.cashProfitUsd)).toBe(-6.25);
  });
});

/** A project without agreed amount, with the worker on its team. */
async function financeWorldProject(
  w: FinanceWorld & { dev: string },
  pricingModel: string,
) {
  const { projectId } = await makeProject(w.boss.actor);
  await onTeam(projectId, w.dev);
  await setProjectPricing(w.boss.actor, {
    projectId,
    expectedPricingVersion: null,
    pricingModel,
    currencyCode: "USD",
    agreedAmount: null,
    hourlyRate: null,
  });
  return projectId;
}

describe("cash report", () => {
  it("groups by month: cash on its own date, costs on the work date", async () => {
    const w = await profitWorld();
    const r = await cashReport(w.boss.actor, { groupBy: "month", ...Q1 });
    expect(
      r.rows.map((x) => [x.key, num(x.netUsd), num(x.cashProfitUsd)]),
    ).toEqual([
      ["2026-01", 600, 520],
      ["2026-02", -100, -90],
      ["2026-03", 0, -6.25],
    ]);
    expect(num(r.totals?.cashProfitUsd)).toBe(423.75);
    expect(r.profitIsEstimate).toBe(true);
    // Outside the range nothing counts.
    const feb = await cashReport(w.boss.actor, {
      groupBy: "year",
      from: "2026-02-01",
      to: "2026-02-28",
    });
    expect(feb.rows.map((x) => [x.key, num(x.grossUsd)])).toEqual([
      ["2026", 0],
    ]);
  });

  it("groups by project, client and country, with filters", async () => {
    const w = await profitWorld();
    const other = await pricedProject(w, "50");
    await pay(w.boss.actor, other.projectId, { amount: "50" });
    for (const [groupBy, key] of [
      ["project", w.projectId],
      ["client", w.clientId],
    ] as const) {
      const r = await cashReport(w.boss.actor, { groupBy, ...Q1 });
      expect(r.rows).toHaveLength(2);
      expect(num(r.rows.find((x) => x.key === key)?.netUsd)).toBe(500);
      expect(num(r.totals?.netUsd)).toBe(550);
    }
    await pool.query("update client set country_code = 'BD' where id = $1", [
      w.clientId,
    ]);
    const c = await cashReport(w.boss.actor, {
      groupBy: "country",
      countryCode: "bd",
      ...Q1,
    });
    expect(c.rows.map((x) => [x.key, num(x.netUsd)])).toEqual([["BD", 500]]);
  });

  it("marketplaces and methods: refunds follow their payment, costs are never allocated", async () => {
    const w = await profitWorld();
    const market = await makeMarketplace(w.boss.actor);
    const method = await makePaymentMethod(w.boss.actor);
    const p = await pay(w.boss.actor, w.projectId, {
      amount: "40",
      marketplaceId: market,
      paymentMethodId: method,
      marketplaceFee: "4",
      processingFee: "0",
    });
    await refund(w.boss.actor, p.transactionId!, { amount: "10" });
    for (const [groupBy, key] of [
      ["marketplace", market],
      ["payment_method", method],
    ] as const) {
      const r = await cashReport(w.boss.actor, { groupBy, ...Q1 });
      const row = r.rows.find((x) => x.key === key)!;
      expect(num(row.netUsd)).toBe(30);
      expect(row).toMatchObject({
        labourCostUsd: null,
        cashProfitUsd: null,
        costReasons: ["cost_not_allocated"],
      });
      // Payments without one are their own group, last.
      expect(r.rows.at(-1)?.key).toBeNull();
    }
    const filtered = await cashReport(w.boss.actor, {
      groupBy: "month",
      marketplaceId: market,
      ...Q1,
    });
    expect(filtered.rows[0].costReasons).toEqual(["cost_not_allocated"]);
  });

  it("bounds the range: 366 days, longer only by year", async () => {
    const w = await financeWorld();
    const range = { from: "2024-01-01", to: "2026-01-01" };
    expect(
      await errorCode(cashReport(w.boss.actor, { groupBy: "month", ...range })),
    ).toBe("VALIDATION");
    expect(
      await errorCode(cashReport(w.boss.actor, { groupBy: "year", ...range })),
    ).toBe("OK");
  });
});

describe("task report", () => {
  it("own figures count once; subtrees add up; other time is kept apart", async () => {
    const w = await financeWorld({ pricingModel: "task_based" });
    const dev = await worker(w);
    await addSalary(w.boss.actor, dev);
    const parent = await insertTask(pool, w.projectId, w.boss.user.id);
    const child = await insertTask(pool, w.projectId, w.boss.user.id, {
      parentId: parent,
    });
    await setTaskPrice(w.boss.actor, {
      taskId: child,
      expectedVersion: null,
      amount: "300",
    });
    await timeOf(w, dev, { taskId: parent });
    await timeOf(w, dev, { taskId: child, minutes: 120 });
    await timeOf(w, dev, { minutes: 30 });
    await pay(w.boss.actor, w.projectId, { amount: "100", taskId: child });
    await sync(w);
    const r = await taskReport(w.boss.actor, { projectId: w.projectId });
    const of = (id: string) => r.tasks.find((t) => t.taskId === id)!;
    expect(num(of(parent).labourCostUsd)).toBe(6.25);
    expect(num(of(parent).subtreeLabourCostUsd)).toBe(18.75);
    expect(num(of(parent).subtreePrice)).toBe(300);
    expect(of(parent).price).toBeNull();
    expect(num(of(child).subtreeLabourCostUsd)).toBe(12.5);
    expect(num(of(child).grossUsd)).toBe(100);
    expect(num(r.other.labourCostUsd)).toBe(3.13);

    // A viewer of some tasks: hidden ones only in `other`, never named.
    const some = await employeeWith(
      [...without("tasks.view"), ["tasks.view", "assigned"]],
      "Some Tasks",
    );
    const s = await taskReport(some.actor, { projectId: w.projectId });
    expect(s.tasks).toEqual([]);
    expect(s.allTasksVisible).toBe(false);
    expect(blob(s)).not.toContain(child);
    // 6.25 + 12.5 + 3.125, rounded once.
    expect(num(s.other.labourCostUsd)).toBe(21.88);
  });
});

describe("employee costs", () => {
  it("per employee; needs Salary Read besides Costs Read", async () => {
    const w = await profitWorld();
    const r = await employeeCostReport(w.boss.actor, Q1);
    expect(r.rows).toMatchObject([{ employeeUserId: w.dev }]);
    expect(num(r.rows[0].labourCostUsd)).toBe(6.25);
    for (const [key, code] of [
      ["finance.fields.salary.edit", "FIELD_FORBIDDEN"],
      ["finance.fields.costs.edit", "FIELD_FORBIDDEN"],
      ["employees.view", "FORBIDDEN"],
      ["timesheets.view_reports", "FORBIDDEN"],
      ["finance.view_reports", "FORBIDDEN"],
    ]) {
      const { actor } = await employeeWith(without(key), "Cost Reader");
      expect(await errorCode(employeeCostReport(actor, Q1)), key).toBe(code);
    }
  });
});

describe("contract report", () => {
  it("completed projects by completion month, open ones apart, cancelled ones never", async () => {
    const w = await financeWorld({ agreedAmount: "100" });
    const done = await pricedProject(w, "70");
    await completeProject(pool, done.projectId);
    const gone = await pricedProject(w, "999");
    await cancelProject(pool, gone.projectId);
    const today = companyToday();
    const range = { from: addDays(today, -30), to: today };
    let r = await contractReport(w.boss.actor, range);
    expect(
      r.completedByMonth.map((m) => [m.projects, num(m.contractValueUsd)]),
    ).toEqual([[1, 70]]);
    expect(num(r.openNow.contractValueUsd)).toBe(100);
    // One project without a price: no sum, only the reason.
    await makeProject(w.boss.actor);
    r = await contractReport(w.boss.actor, range);
    expect(r.openNow).toMatchObject({
      projects: 2,
      contractValueUsd: null,
      complete: false,
      reasons: ["price_not_set"],
    });
  });
});

describe("report privacy", () => {
  it("each missing field group removes its values and any profit", async () => {
    const w = await profitWorld();
    for (const [group, reason, hidden] of [
      ["revenue", "revenue_restricted", "grossUsd"],
      ["fees", "fees_restricted", "processingFeesUsd"],
      ["costs", "costs_restricted", "labourCostUsd"],
    ]) {
      const { actor } = await employeeWith(
        without(`finance.fields.${group}.edit`),
        "Partial Reader",
      );
      const [p] = (await projectReport(actor, {})).rows;
      const c = await cashReport(actor, { groupBy: "month", ...Q1 });
      for (const row of [p, ...c.rows, c.totals!]) {
        expect(row).not.toHaveProperty(hidden);
        expect(row.cashProfitUsd ?? null).toBeNull();
        expect(row.profitReasons).toContain(reason);
        if (group !== "costs") expect(row.netAfterFeesUsd ?? null).toBeNull();
      }
    }
  });

  it("the summary gives no net after fees without revenue Read", async () => {
    const w = await profitWorld();
    const { actor } = await employeeWith(
      [...FULL, ["finance.view", "all"], ...fieldRead("fees")],
      "Fees Reader",
    );
    const s = await projectFinanceSummary(actor, { projectId: w.projectId });
    expect(num(s.marketplaceFeesUsd)).toBe(50);
    expect(s.netAfterFeesUsd).toBeNull();
  });

  it("costs need Timesheets reports at All, never billing Read", async () => {
    const w = await profitWorld();
    const row = async (...keys: string[]) => {
      const { actor } = await employeeWith(without(...keys), "Time Reader");
      return (await projectReport(actor, {})).rows[0];
    };
    expect(await row("timesheets.view_reports")).toMatchObject({
      labourCostUsd: null,
      costReasons: ["time_restricted"],
    });
    expect(
      num((await row("timesheets.fields.billing.edit")).labourCostUsd),
    ).toBe(6.25);
  });

  it("hourly charges without billing Read are incomplete, not zero", async () => {
    const w = await financeWorld({ pricingModel: "hourly" });
    const dev = await worker(w);
    await timeOf(w, dev, { minutes: 60 });
    expect(num((await projectReport(w.boss.actor, {})).rows[0].amountDue)).toBe(
      50,
    );
    const { actor } = await employeeWith(
      without("timesheets.fields.billing.edit"),
      "No Billing",
    );
    expect((await projectReport(actor, {})).rows[0]).toMatchObject({
      amountDue: null,
      complete: false,
      reasons: ["time_restricted"],
      settlementStatus: "not_set",
    });
  });

  it("balance filters need the values they reveal", async () => {
    const w = await financeWorld();
    expect(w.projectId).toBeTruthy();
    for (const key of [
      "finance.fields.revenue.edit",
      "projects.fields.pricing.edit",
    ]) {
      const { actor } = await employeeWith(without(key), "Filter Reader");
      expect(
        await errorCode(projectReport(actor, { balance: "outstanding" })),
        key,
      ).toBe("FIELD_FORBIDDEN");
    }
  });

  it("only projects in scope; totals only when nothing is hidden", async () => {
    const w = await profitWorld();
    const { actor } = await employeeWith(
      [
        ...FULL,
        ...TASKS_ALL,
        ...TIME_ALL,
        ...financeAt("own"),
        ...FIN_FIELDS_EDIT,
      ],
      "Own Reports",
    );
    expect((await projectReport(actor, {})).rows).toEqual([]);
    const c = await cashReport(actor, { groupBy: "project", ...Q1 });
    expect(c).toMatchObject({ rows: [], totals: null, companyWide: false });
    expect(await errorCode(taskReport(actor, { projectId: w.projectId }))).toBe(
      "NOT_FOUND",
    );
  });

  it("client figures need clients.view and cover only visible clients", async () => {
    const w = await profitWorld();
    expect(w.projectId).toBeTruthy();
    const input = { groupBy: "client", ...Q1 };
    const none = await employeeWith(without("clients.view"), "No Clients");
    expect(await errorCode(cashReport(none.actor, input))).toBe("FORBIDDEN");
    const own = await employeeWith(
      [...without("clients.view"), ["clients.view", "own"]],
      "Own Clients",
    );
    expect(await cashReport(own.actor, input)).toMatchObject({
      rows: [],
      totals: null,
    });
  });

  it("needs view_reports", async () => {
    await financeWorld();
    const { actor } = await employeeWith(
      [...FULL, ...FIN_ALL.filter(([k]) => k !== "finance.view_reports")],
      "No Reports",
    );
    expect(await errorCode(projectReport(actor, {}))).toBe("FORBIDDEN");
    expect(
      await errorCode(cashReport(actor, { groupBy: "month", ...Q1 })),
    ).toBe("FORBIDDEN");
  });
});
