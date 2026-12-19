// Pure Finance arithmetic (FN3/FN4/FN5): exact decimals, currency
// precision and FX, explicit zero vs missing, rate periods, monthly
// boundaries, task roll-ups and fee formulas. No database.
import { describe, expect, it } from "vitest";
import { add, cmp, dec, divRound, mul, round, str, sum } from "@/lib/money";
import {
  checkMoney,
  checkPercent,
  checkUsdRate,
  compare,
  feeFromRule,
  hourlyCharge,
  lastBilledMonth,
  minus,
  monthlyCharge,
  monthsBetween,
  rateOn,
  rollupTaskPrices,
  knownTaskTotal,
  toUsd,
  total,
  type PricedTask,
  costFigure,
  hourlyCostUsd,
  marginPercent,
  rollupTaskCosts,
} from "../calc";

describe("lib/money", () => {
  it("adds exactly where floating point would not", () => {
    expect(str(add(dec("0.1"), dec("0.2")))).toBe("0.3");
    expect(str(sum(["1500.0000", "0.0001", "-0.0001"]))).toBe("1500.0000");
  });

  it("rounds half away from zero, like PostgreSQL round(numeric)", () => {
    expect(str(round(dec("2.345"), 2))).toBe("2.35");
    expect(str(round(dec("-2.345"), 2))).toBe("-2.35");
    expect(str(round(dec("2.344999"), 2))).toBe("2.34");
    expect(str(round(dec("0.5"), 0))).toBe("1");
  });

  it("divides with one rounding", () => {
    expect(str(divRound(dec("100"), BigInt(3), 4))).toBe("33.3333");
    expect(str(divRound(dec("2"), BigInt(3), 2))).toBe("0.67");
  });

  it("multiplies large values without overflow or precision loss", () => {
    const v = mul(dec("999999999999999.9999"), dec("123456.123456789012"));
    expect(cmp(v, dec("0"))).toBe(1);
    expect(v).toEqual({
      units: BigInt("9999999999999999999") * BigInt("123456123456789012"),
      scale: 16,
    });
  });

  it("refuses to silently round when formatting", () => {
    expect(() => str(dec("1.005"), 2)).toThrow();
    expect(() => dec("1e5")).toThrow();
    expect(() => dec("0x10")).toThrow();
  });
});

describe("amount, rate and percentage checks", () => {
  it("uses the currency's minor units; zero only where allowed", () => {
    expect(checkMoney("10.50", "USD").ok).toBe(true);
    expect(checkMoney("10.505", "USD").ok).toBe(false);
    expect(checkMoney("1000", "JPY").ok).toBe(true);
    expect(checkMoney("1000.5", "JPY").ok).toBe(false);
    expect(checkMoney("0", "USD").ok).toBe(false);
    expect(checkMoney("0", "USD", true).ok).toBe(true);
    expect(checkMoney("-1", "USD", true).ok).toBe(false);
  });

  it("USD rates: positive, 6 integer digits, 12 decimals, exactly 1 for USD", () => {
    expect(checkUsdRate("1.085", "EUR")).toEqual({ ok: true, value: "1.085" });
    expect(checkUsdRate("0.000000000001", "IDR").ok).toBe(true);
    expect(checkUsdRate("0.0000000000001", "IDR").ok).toBe(false);
    expect(checkUsdRate("1000000", "EUR").ok).toBe(false);
    expect(checkUsdRate("0", "EUR").ok).toBe(false);
    expect(checkUsdRate("1", "USD").ok).toBe(true);
    expect(checkUsdRate("1.00", "USD").ok).toBe(true);
    expect(checkUsdRate("1.1", "USD").ok).toBe(false);
    expect(checkUsdRate("-1", "EUR").ok).toBe(false);
  });

  it("percentages 0–100 with 4 decimals", () => {
    expect(checkPercent("0").ok).toBe(true);
    expect(checkPercent("100").ok).toBe(true);
    expect(checkPercent("100.0001").ok).toBe(false);
    expect(checkPercent("2.9999").ok).toBe(true);
    expect(checkPercent("2.99999").ok).toBe(false);
  });

  it("converts to USD with the transaction's own rate, rounded to cents once", () => {
    expect(toUsd("100.00", "1.085")).toBe("108.50");
    expect(toUsd("0.01", "0.004")).toBe("0.00");
    expect(toUsd("12345.67", "0.0123456789")).toBe("152.42");
  });

  it("totals and differences stay exact", () => {
    expect(total(["0.1", "0.2", "0.3"])).toBe("0.6");
    expect(minus("100", "100.0000")).toBe("0");
    expect(compare("100.0000", "100")).toBe(0);
  });
});

describe("rate periods and charges", () => {
  const periods = [
    { effectiveFrom: "2026-02-01", amount: "60" },
    { effectiveFrom: "2026-03-01", amount: "70" },
  ];

  it("uses the base rate before the first period and the latest period after", () => {
    expect(rateOn("2026-01-31", "50", periods)).toBe("50");
    expect(rateOn("2026-02-01", "50", periods)).toBe("60");
    expect(rateOn("2026-03-15", "50", periods)).toBe("70");
    expect(rateOn("2026-01-31", null, periods)).toBeNull();
  });

  it("hourly: billable minutes × rate on the work date, rounded once", () => {
    expect(
      hourlyCharge(
        [
          { workDate: "2026-01-31", billableMinutes: 20 },
          { workDate: "2026-01-31", billableMinutes: 20 },
          { workDate: "2026-02-10", billableMinutes: 90 },
        ],
        "50",
        periods,
        "USD",
      ),
    ).toBe("123.33"); // (40×50 + 90×60) / 60 = 123.333…
    // Zero billable minutes count nothing, even without a rate.
    expect(
      hourlyCharge(
        [{ workDate: "2025-01-01", billableMinutes: 0 }],
        null,
        [],
        "USD",
      ),
    ).toBe("0");
    expect(
      hourlyCharge(
        [{ workDate: "2025-01-01", billableMinutes: 5 }],
        null,
        [],
        "USD",
      ),
    ).toBeNull();
  });

  it("monthly: inclusive months, the amount in force each month, no proration", () => {
    const months = monthsBetween("2025-12-01", "2026-03-01");
    expect(months).toEqual([
      "2025-12-01",
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
    ]);
    expect(monthlyCharge(months, "50", periods)).toBe("230");
    expect(monthsBetween("2026-03-01", "2026-02-01")).toEqual([]);
    expect(monthsBetween("2026-03-01", "2026-03-01")).toEqual(["2026-03-01"]);
  });

  it("last billed month: end month, closing month, reopen review, never the future", () => {
    const base = {
      explicitEnd: null,
      closedMonth: null,
      lastClosedMonthBeforeReopen: null,
      reopenedAfterConfirmation: false,
      currentMonth: "2026-05-01",
    };
    expect(lastBilledMonth(base)).toEqual({
      month: "2026-05-01",
      review: false,
    });
    expect(lastBilledMonth({ ...base, explicitEnd: "2026-03-01" }).month).toBe(
      "2026-03-01",
    );
    expect(lastBilledMonth({ ...base, explicitEnd: "2027-01-01" }).month).toBe(
      "2026-05-01",
    );
    expect(lastBilledMonth({ ...base, closedMonth: "2026-02-01" }).month).toBe(
      "2026-02-01",
    );
    expect(
      lastBilledMonth({
        ...base,
        lastClosedMonthBeforeReopen: "2026-02-01",
        reopenedAfterConfirmation: true,
      }),
    ).toEqual({ month: "2026-02-01", review: true });
    expect(
      lastBilledMonth({ ...base, lastClosedMonthBeforeReopen: "2026-02-01" }),
    ).toEqual({ month: "2026-05-01", review: false });
  });
});

describe("task price roll-up", () => {
  const t = (
    id: string,
    parentId: string | null,
    price: string | null,
    o: Partial<PricedTask> = {},
  ): PricedTask => ({
    id,
    parentId,
    price,
    cancelled: false,
    currency: price === null ? null : "USD",
    ...o,
  });

  it("an explicit parent price wins over its subtasks", () => {
    const r = rollupTaskPrices(
      [t("a", null, "500"), t("b", "a", "300"), t("c", "a", "400")],
      "USD",
    );
    expect(r).toMatchObject({ total: "500", complete: true });
  });

  it("an unpriced parent counts its children", () => {
    const r = rollupTaskPrices(
      [t("a", null, null), t("b", "a", "300"), t("c", "a", "0")],
      "USD",
    );
    expect(r).toMatchObject({ total: "300", complete: true });
    expect(r.values.get("c")).toBe("0");
  });

  it("explicit zero counts as zero; a missing price makes the total partial", () => {
    expect(rollupTaskPrices([t("a", null, "0")], "USD")).toMatchObject({
      total: "0",
      complete: true,
    });
    const r = rollupTaskPrices(
      [t("a", null, "100"), t("b", null, null)],
      "USD",
    );
    expect(r).toMatchObject({
      total: null,
      complete: false,
      reasons: ["task_price_missing"],
    });
    expect(knownTaskTotal(r, ["a", "b"])).toBe("100");
  });

  it("a cancelled task's own price is excluded; its subtasks still count", () => {
    const r = rollupTaskPrices(
      [
        t("a", null, "900", { cancelled: true }),
        t("b", "a", "100"),
        t("c", null, "50"),
      ],
      "USD",
    );
    expect(r).toMatchObject({ total: "150", complete: true });
    // A cancelled leaf counts nothing and is not "missing".
    expect(
      rollupTaskPrices(
        [t("x", null, null, { cancelled: true }), t("y", null, "5")],
        "USD",
      ),
    ).toMatchObject({
      total: "5",
      complete: true,
    });
  });

  it("below an explicitly priced task nothing can make the total partial", () => {
    expect(
      rollupTaskPrices(
        [
          t("a", null, "1000"),
          t("b", "a", null),
          t("c", "a", "5", { currency: "EUR" }),
        ],
        "USD",
      ),
    ).toMatchObject({ total: "1000", complete: true, reasons: [] });
    // A cancelled parent does not count itself: its children do.
    expect(
      rollupTaskPrices(
        [t("a", null, "1000", { cancelled: true }), t("b", "a", null)],
        "USD",
      ),
    ).toMatchObject({
      total: null,
      complete: false,
      reasons: ["task_price_missing"],
    });
  });

  it("completed tasks count like open ones (no status filter in the roll-up)", () => {
    expect(
      rollupTaskPrices([t("a", null, "10"), t("b", null, "20")], "USD").total,
    ).toBe("30");
  });

  it("never combines currencies", () => {
    const r = rollupTaskPrices(
      [t("a", null, "100"), t("b", null, "100", { currency: "EUR" })],
      "USD",
    );
    expect(r).toMatchObject({
      total: null,
      complete: false,
      reasons: ["currency_mismatch"],
    });
  });

  it("no tasks: price not set; a subtask of a hidden parent arrives as top-level", () => {
    expect(rollupTaskPrices([], "USD")).toMatchObject({
      total: null,
      reasons: ["price_not_set"],
    });
    // "b"'s parent "hidden" is not in the viewer's tree.
    expect(rollupTaskPrices([t("b", "hidden", "40")], "USD")).toMatchObject({
      total: "40",
    });
  });
});

describe("fees from rules", () => {
  const rule = (o: Partial<Parameters<typeof feeFromRule>[0]> = {}) => ({
    basis: "gross" as const,
    percent: null,
    fixedAmount: null,
    fixedCurrency: null,
    ...o,
  });

  it("percentage of gross, rounded once to minor units", () => {
    expect(feeFromRule(rule({ percent: "10" }), "1000", "0", "USD")).toBe(
      "100",
    );
    expect(feeFromRule(rule({ percent: "2.9" }), "33.33", "0", "USD")).toBe(
      "0.97",
    );
    expect(feeFromRule(rule({ percent: "2.9" }), "1000", "0", "JPY")).toBe(
      "29",
    );
  });

  it("processing basis after the actual marketplace fee", () => {
    expect(
      feeFromRule(
        rule({ basis: "after_marketplace_fee", percent: "3" }),
        "1000",
        "100",
        "USD",
      ),
    ).toBe("27");
    expect(feeFromRule(rule({ percent: "3" }), "1000", "100", "USD")).toBe(
      "30",
    );
  });

  it("percentage plus fixed in the payment currency; capped at the basis", () => {
    expect(
      feeFromRule(
        rule({ percent: "2.9", fixedAmount: "0.30", fixedCurrency: "USD" }),
        "100",
        "0",
        "USD",
      ),
    ).toBe("3.2");
    expect(
      feeFromRule(
        rule({ fixedAmount: "5", fixedCurrency: "USD" }),
        "2",
        "0",
        "USD",
      ),
    ).toBe("2");
    expect(feeFromRule(rule({ percent: "0" }), "100", "0", "USD")).toBe("0");
  });

  it("a fixed part in another currency is never converted: manual entry (null)", () => {
    expect(
      feeFromRule(
        rule({ fixedAmount: "1", fixedCurrency: "EUR" }),
        "100",
        "0",
        "USD",
      ),
    ).toBeNull();
  });
});

describe("costs and margins", () => {
  const known = (v: string) => ({
    known: v,
    missing: false,
    stale: false,
    unknown: false,
  });

  it("hourly cost: salary × rate × 60 ÷ monthly minutes", () => {
    expect(hourlyCostUsd("1000", "1", 9600)).toBe("6.25");
    expect(hourlyCostUsd("50000", "0.0091", 9600)).toBe("2.8438");
    expect(hourlyCostUsd("0", "1", 9600)).toBe("0");
  });

  it("a total is rounded once; no time costs 0", () => {
    // 3 × 0.005 = 0.015 → 0.02 (rounding each first would give 0.03).
    expect(
      costFigure([known("0.005"), known("0.005"), known("0.005")]),
    ).toEqual({ labourCostUsd: "0.02", complete: true, reasons: [] });
    expect(costFigure([]).labourCostUsd).toBe("0");
  });

  it("anything missing, stale or unknown leaves no figure, only reasons", () => {
    expect(
      costFigure([
        known("5"),
        { ...known("0"), missing: true },
        { ...known("0"), unknown: true },
      ]),
    ).toEqual({
      labourCostUsd: null,
      complete: false,
      reasons: ["cost_missing", "cost_unknown"],
    });
  });

  it("margins: 2 decimals, negative allowed, none without a positive base", () => {
    expect(marginPercent("1", "3")).toBe("33.33");
    expect(marginPercent("-5.5", "10")).toBe("-55");
    expect(marginPercent("0.125", "0.5")).toBe("25");
    expect(marginPercent("5", "0")).toBeNull();
    expect(marginPercent("5", "-1")).toBeNull();
  });

  it("subtree costs count every task's own time once", () => {
    const r = rollupTaskCosts(
      [
        { id: "a", parentId: null },
        { id: "b", parentId: "a" },
        { id: "c", parentId: "b" },
      ],
      new Map([
        ["a", known("1")],
        ["b", known("2")],
        ["c", known("4")],
      ]),
    );
    const cost = (id: string) => costFigure(r.get(id)!).labourCostUsd;
    expect([cost("a"), cost("b"), cost("c")]).toEqual(["7", "6", "4"]);
  });
});
