// Duration parsing and formatting (lib/duration.ts), and session spans.
// Pure: no database. Lives under server/ because Vitest only collects tests
// from server/, features/, scripts/ and test/.
import { describe, expect, it } from "vitest";
import {
  decimalHoursToMinutes,
  formatDecimalHours,
  formatMinutes,
  intervalsOverlap,
  parseClockTime,
  parseDuration,
  sessionSpan,
  sumMinutes,
} from "@/lib/duration";

const minutes = (s: string) => {
  const r = parseDuration(s);
  if (!r.ok) throw new Error(r.message);
  return r.minutes;
};

describe("parseDuration", () => {
  it("accepts h:mm", () => {
    expect(minutes("1:30")).toBe(90);
    expect(minutes("0:05")).toBe(5);
    expect(minutes("24:00")).toBe(1440);
  });

  it("converts decimal hours exactly", () => {
    expect(minutes("1.25")).toBe(75);
    expect(minutes("1.25h")).toBe(75);
    expect(minutes("0.5")).toBe(30);
    expect(minutes("0.1")).toBe(6);
    expect(minutes("2")).toBe(120);
    expect(minutes("7.75")).toBe(465);
  });

  it("refuses decimal hours that are not whole minutes (never rounds)", () => {
    for (const s of ["0.01", "1.333", "0.123"]) {
      expect(parseDuration(s).ok, s).toBe(false);
    }
  });

  it("accepts hour and minute units", () => {
    expect(minutes("1h 30m")).toBe(90);
    expect(minutes("90m")).toBe(90);
    expect(minutes("2h")).toBe(120);
    expect(minutes("45min")).toBe(45);
  });

  it("refuses blank, negative and malformed values", () => {
    for (const s of ["", "   ", "-1", "-0:30", "abc", "1:60", "1,5", "1.5.5"]) {
      expect(parseDuration(s).ok, s).toBe(false);
    }
  });

  it("returns zero as zero (callers decide whether it is allowed)", () => {
    expect(minutes("0")).toBe(0);
    expect(minutes("0:00")).toBe(0);
  });

  it("decimalHoursToMinutes uses integer arithmetic", () => {
    expect(decimalHoursToMinutes("1", "25")).toEqual({ ok: true, minutes: 75 });
    expect(decimalHoursToMinutes("0", "3")).toEqual({ ok: true, minutes: 18 });
    expect(decimalHoursToMinutes("0", "33").ok).toBe(false);
  });
});

describe("formatting", () => {
  it("formats h:mm", () => {
    expect(formatMinutes(0)).toBe("0:00");
    expect(formatMinutes(75)).toBe("1:15");
    expect(formatMinutes(1440)).toBe("24:00");
    expect(formatMinutes(-30)).toBe("-0:30");
  });

  it("formats decimal hours, rounded half up for display only", () => {
    expect(formatDecimalHours(75)).toBe("1.25");
    expect(formatDecimalHours(20)).toBe("0.33");
    expect(formatDecimalHours(40)).toBe("0.67");
    expect(formatDecimalHours(1, 2)).toBe("0.02");
    expect(formatDecimalHours(90, 0)).toBe("2");
    expect(formatDecimalHours(-75)).toBe("-1.25");
  });

  it("sums whole minutes only", () => {
    expect(sumMinutes([75, 15, 0])).toBe(90);
    expect(() => sumMinutes([1.5])).toThrow();
  });
});

describe("sessionSpan", () => {
  it("09:00–11:30 is 150 minutes on the same day", () => {
    expect(sessionSpan("09:00", "11:30")).toEqual({
      ok: true,
      startMinute: 540,
      minutes: 150,
      endsNextDay: false,
    });
  });

  it("22:00–02:00 is an overnight session of 240 minutes", () => {
    expect(sessionSpan("22:00", "02:00")).toEqual({
      ok: true,
      startMinute: 1320,
      minutes: 240,
      endsNextDay: true,
    });
  });

  it("refuses equal start and end unless a full day is chosen", () => {
    expect(sessionSpan("09:00", "09:00").ok).toBe(false);
    expect(sessionSpan("09:00", "09:00", true)).toEqual({
      ok: true,
      startMinute: 540,
      minutes: 1440,
      endsNextDay: true,
    });
    expect(sessionSpan("09:00", "10:00", true).ok).toBe(false);
  });

  it("refuses malformed clock times", () => {
    for (const [s, e] of [
      ["9:00", "10:00"],
      ["24:00", "01:00"],
      ["09:60", "10:00"],
      ["09:00", ""],
    ]) {
      expect(sessionSpan(s, e).ok, `${s}-${e}`).toBe(false);
    }
    expect(parseClockTime("23:59")).toBe(1439);
    expect(parseClockTime("7:00")).toBeNull();
  });

  it("treats intervals as half-open (touching does not overlap)", () => {
    expect(
      intervalsOverlap({ start: 0, end: 10 }, { start: 10, end: 20 }),
    ).toBe(false);
    expect(
      intervalsOverlap({ start: 0, end: 11 }, { start: 10, end: 20 }),
    ).toBe(true);
  });
});
