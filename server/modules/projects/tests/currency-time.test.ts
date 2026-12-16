// Pure helpers: currency-exact amounts (lib/currency.ts) and the company
// timezone (lib/company-time.ts). No database.
import { afterEach, describe, expect, it } from "vitest";
import {
  addDays,
  companyDate,
  companyTimeZone,
  DEFAULT_COMPANY_TIMEZONE,
  isValidTimeZone,
} from "@/lib/company-time";
import {
  CURRENCY_MINOR_UNITS,
  DEFAULT_CURRENCY,
  checkAmount,
  formatAmount,
  isCurrencyCode,
  toInputAmount,
} from "@/lib/currency";

describe("currency", () => {
  it("USD is the default and minor units follow ISO 4217", () => {
    expect(DEFAULT_CURRENCY).toBe("USD");
    expect(CURRENCY_MINOR_UNITS.USD).toBe(2);
    expect(CURRENCY_MINOR_UNITS.JPY).toBe(0);
    expect(CURRENCY_MINOR_UNITS.KWD).toBe(3);
    expect(CURRENCY_MINOR_UNITS.CLF).toBe(4);
    expect(isCurrencyCode("BDT")).toBe(true);
    expect(isCurrencyCode("usd")).toBe(false);
    expect(isCurrencyCode("XYZ")).toBe(false);
  });

  it("accepts exact positive amounts within the currency's decimals", () => {
    expect(checkAmount("10", "USD")).toEqual({ ok: true, value: "10" });
    expect(checkAmount("10.5", "USD")).toMatchObject({ ok: true });
    expect(checkAmount("10.55", "USD")).toMatchObject({ ok: true });
    expect(checkAmount("1000", "JPY")).toMatchObject({ ok: true });
    expect(checkAmount("1.234", "KWD")).toMatchObject({ ok: true });
    expect(checkAmount("999999999999999.99", "USD")).toMatchObject({
      ok: true,
    });
  });

  it("rejects rounding, zero, negatives, exponents, separators and oversize values", () => {
    for (const [raw, cur] of [
      ["10.555", "USD"],
      ["10.5", "JPY"],
      ["1.2345", "KWD"],
      ["0", "USD"],
      ["0.00", "USD"],
      ["-1", "USD"],
      ["1e3", "USD"],
      ["1,000", "USD"],
      [" ", "USD"],
      ["abc", "USD"],
      ["1234567890123456", "USD"],
      ["10", "XXX"],
    ] as const) {
      expect(checkAmount(raw, cur).ok, `${raw} ${cur}`).toBe(false);
    }
  });

  it("formats with the currency's decimals and restores input values", () => {
    expect(formatAmount("1234567.5000", "USD")).toBe("USD 1,234,567.50");
    expect(formatAmount("1000.0000", "JPY")).toBe("JPY 1,000");
    expect(formatAmount("1.2340", "KWD")).toBe("KWD 1.234");
    expect(toInputAmount("12.3400")).toBe("12.34");
    expect(toInputAmount("12.0000")).toBe("12");
  });
});

describe("company time", () => {
  const saved = process.env.COMPANY_TIMEZONE;
  afterEach(() => {
    if (saved === undefined) delete process.env.COMPANY_TIMEZONE;
    else process.env.COMPANY_TIMEZONE = saved;
  });

  it("defaults to Asia/Dhaka and ignores invalid configuration", () => {
    delete process.env.COMPANY_TIMEZONE;
    expect(companyTimeZone()).toBe(DEFAULT_COMPANY_TIMEZONE);
    expect(DEFAULT_COMPANY_TIMEZONE).toBe("Asia/Dhaka");
    process.env.COMPANY_TIMEZONE = "Not/AZone";
    expect(companyTimeZone()).toBe("Asia/Dhaka");
    process.env.COMPANY_TIMEZONE = "Europe/London";
    expect(companyTimeZone()).toBe("Europe/London");
    expect(isValidTimeZone("Asia/Dhaka")).toBe(true);
  });

  it("dates follow the company day, not UTC (Dhaka is UTC+6)", () => {
    // 2026-03-31 20:30 UTC is already 1 April in Dhaka.
    const at = new Date("2026-03-31T20:30:00Z");
    expect(companyDate(at, "Asia/Dhaka")).toBe("2026-04-01");
    expect(companyDate(at, "UTC")).toBe("2026-03-31");
    expect(companyDate(new Date("2026-03-31T17:59:59Z"), "Asia/Dhaka")).toBe(
      "2026-03-31",
    );
  });

  it("adds calendar days across month, year and leap-day boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-05-10", 30)).toBe("2026-06-09");
  });
});
