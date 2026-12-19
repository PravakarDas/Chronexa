import { describe, expect, it } from "vitest";
import { formatAmount } from "@/lib/currency";
import { INCOMPLETE_REASONS } from "@/server/modules/finance/constants";
import { REASON_LABELS, costState, href, monthLabel } from "./labels";

const usd = (value: string) => formatAmount(value, "USD");

describe("finance labels", () => {
  it("every incomplete reason has a text", () => {
    for (const r of Object.values(INCOMPLETE_REASONS))
      expect(REASON_LABELS[r], r).toBeTruthy();
  });

  it("formats beyond the precision of a float, negatives included", () => {
    expect(usd("9007199254740993.01")).toBe("USD 9,007,199,254,740,993.01");
    expect(usd("-1234.5")).toBe("USD -1,234.50");
    expect(usd("0")).toBe("USD 0.00");
  });

  it("cost state: the problem to fix first; restricted is never current", () => {
    expect(costState(true, [])).toBe("current");
    expect(costState(false, ["cost_unknown", "cost_missing"])).toBe("missing");
    expect(costState(false, ["cost_unknown", "cost_stale"])).toBe("stale");
    expect(costState(false, ["cost_unknown"])).toBe("unknown");
    expect(costState(false, ["costs_restricted"])).toBe("unavailable");
  });

  it("months and links", () => {
    expect(monthLabel("2026-03")).toBe("Mar 2026");
    expect(monthLabel("2026")).toBe("2026");
    expect(href("/finance", { a: "", b: null, c: "x y", page: 2 })).toBe(
      "/finance?c=x+y&page=2",
    );
  });
});
