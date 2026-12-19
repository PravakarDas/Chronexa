// Exact commission split (pure; no database).
import { describe, expect, it } from "vitest";
import { dec, str, sum } from "@/lib/money";
import { negate, splitEqually } from "../calc";

const amounts = (total: string, ids: string[]) =>
  splitEqually(total, ids).map((s) => s.amount);

describe("splitEqually", () => {
  it("divides equally and gives the remaining cents in id order", () => {
    expect(amounts("30.0000", ["a"])).toEqual(["30.00"]);
    expect(amounts("30", ["a", "b"])).toEqual(["15.00", "15.00"]);
    expect(amounts("10", ["a", "b", "c"])).toEqual(["3.34", "3.33", "3.33"]);
    expect(amounts("0.02", ["a", "b", "c"])).toEqual(["0.01", "0.01", "0.00"]);
    expect(amounts("0", ["a", "b"])).toEqual(["0.00", "0.00"]);
  });

  it("does not depend on the input order and ignores repeats", () => {
    expect(splitEqually("10", ["c", "a", "b", "a"])).toEqual(
      splitEqually("10", ["a", "b", "c"]),
    );
  });

  it("always adds up to the commission", () => {
    for (const total of ["0.01", "1.99", "30", "99.97", "123456789012.35"]) {
      for (let n = 1; n <= 50; n += 1) {
        const ids = Array.from({ length: n }, (_, i) => `id${100 + i}`);
        expect(str(sum(amounts(total, ids)), 2)).toBe(str(dec(total), 2));
      }
    }
  });

  it("needs a developer", () => {
    expect(() => splitEqually("10", [])).toThrow();
  });
});

it("negate is exact and has no negative zero", () => {
  expect(negate("3.3400")).toBe("-3.3400");
  expect(negate("-3.34")).toBe("3.34");
  expect(negate("0.0000")).toBe("0.0000");
});
