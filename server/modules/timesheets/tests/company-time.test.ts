// Company-timezone helpers used by time entries (lib/company-time.ts):
// local wall-clock ↔ instant, Sunday weeks, day differences. Pure.
import { describe, expect, it } from "vitest";
import {
  COMPANY_WEEK_START_DAY,
  DEFAULT_COMPANY_TIMEZONE,
  companyLocalToInstant,
  daysBetween,
  dayOfWeek,
  instantToCompanyLocal,
  isIsoDate,
  weekDates,
  weekStartOf,
  zoneOffsetMinutes,
} from "@/lib/company-time";

const TZ = DEFAULT_COMPANY_TIMEZONE; // Asia/Dhaka, UTC+6, no DST

describe("company local time", () => {
  it("Dhaka is UTC+6", () => {
    expect(zoneOffsetMinutes(new Date("2026-12-18T00:00:00Z"), TZ)).toBe(360);
  });

  it("converts a local time on a work date to the exact instant", () => {
    expect(companyLocalToInstant("2026-12-18", 9 * 60, TZ).toISOString()).toBe(
      "2026-12-18T03:00:00.000Z",
    );
    // Local midnight is 18:00 UTC of the previous day.
    expect(companyLocalToInstant("2026-12-18", 0, TZ).toISOString()).toBe(
      "2026-12-17T18:00:00.000Z",
    );
    // Minutes past 24:00 are the next day.
    expect(
      companyLocalToInstant("2026-12-18", 1440 + 120, TZ).toISOString(),
    ).toBe("2026-12-18T20:00:00.000Z");
  });

  it("converts back to the company date and clock time", () => {
    expect(instantToCompanyLocal(new Date("2026-12-17T18:30:00Z"), TZ)).toEqual(
      {
        date: "2026-12-18",
        time: "00:30",
      },
    );
    expect(instantToCompanyLocal(new Date("2026-12-17T17:30:00Z"), TZ)).toEqual(
      {
        date: "2026-12-17",
        time: "23:30",
      },
    );
  });

  it("refuses invalid dates and minutes", () => {
    expect(() => companyLocalToInstant("2026-02-30", 0, TZ)).toThrow();
    expect(() => companyLocalToInstant("2026-12-18", -1, TZ)).toThrow();
    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("2028-02-29")).toBe(true);
  });
});

describe("company weeks (Sunday first, D11)", () => {
  it("starts on Sunday", () => {
    expect(COMPANY_WEEK_START_DAY).toBe(0);
    // 2026-12-18 is a Friday; its week starts on Sunday 2026-12-13.
    expect(dayOfWeek("2026-12-18")).toBe(5);
    expect(weekStartOf("2026-12-18")).toBe("2026-12-13");
    expect(weekStartOf("2026-12-13")).toBe("2026-12-13");
    expect(weekStartOf("2026-12-19")).toBe("2026-12-13");
    expect(weekStartOf("2026-12-20")).toBe("2026-12-20");
  });

  it("lists seven dates across a month and year end", () => {
    expect(weekDates("2026-12-27")).toEqual([
      "2026-12-27",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
  });

  it("counts whole days", () => {
    expect(daysBetween("2026-12-01", "2026-12-18")).toBe(17);
    expect(daysBetween("2026-12-18", "2026-12-01")).toBe(-17);
    expect(daysBetween("2026-01-01", "2026-12-31")).toBe(364);
  });
});
