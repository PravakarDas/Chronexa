// Form helpers of the timesheet pages: exact whole minutes (nothing is
// rounded) and the browser-side session checks, which mirror the server
// (session-math) so the form explains problems before saving.
import { describe, expect, it } from "vitest";
import { checkSessions, hours, hoursMinutes, splitMinutes } from "./time";

describe("hoursMinutes", () => {
  it("converts whole hours and minutes exactly", () => {
    expect(hoursMinutes("7", "30")).toEqual({ ok: true, minutes: 450 });
    expect(hoursMinutes("", "45")).toEqual({ ok: true, minutes: 45 });
    expect(hoursMinutes("24", "0")).toEqual({ ok: true, minutes: 1440 });
  });

  it("refuses decimals, out-of-range minutes, zero and more than 24 hours", () => {
    expect(hoursMinutes("1.5", "0").ok).toBe(false);
    expect(hoursMinutes("1", "60").ok).toBe(false);
    expect(hoursMinutes("0", "0").ok).toBe(false);
    expect(hoursMinutes("24", "1").ok).toBe(false);
    expect(hoursMinutes("-1", "0").ok).toBe(false);
  });

  it("allows an explicit zero with min 0 (planned hours, billable part)", () => {
    expect(hoursMinutes("0", "0", { min: 0 })).toEqual({
      ok: true,
      minutes: 0,
    });
    expect(hoursMinutes("2", "0", { min: 0, max: 90 }).ok).toBe(false);
  });

  it("round-trips through splitMinutes", () => {
    expect(splitMinutes(437)).toEqual({ h: "7", m: "17" });
    expect(splitMinutes(null)).toEqual({ h: "", m: "" });
    expect(hours(437)).toBe("7:17 h");
  });
});

describe("checkSessions", () => {
  const past = { date: "2026-12-20", minute: 12 * 60 };

  it("adds sessions, including overnight and an explicit full day", () => {
    const r = checkSessions(
      [
        { start: "09:00", end: "11:30", fullDay: false },
        { start: "22:00", end: "02:00", fullDay: false },
      ],
      "2026-12-10",
      past,
    );
    expect(r.problem).toBeNull();
    expect(r.total).toBe(150 + 240);
    expect(
      checkSessions(
        [{ start: "08:00", end: "08:00", fullDay: true }],
        "2026-12-10",
        past,
      ).total,
    ).toBe(1440);
  });

  it("refuses same start and end without full day, overlaps and a total over 24 hours", () => {
    expect(
      checkSessions(
        [{ start: "08:00", end: "08:00", fullDay: false }],
        "2026-12-10",
        past,
      ).problem,
    ).not.toBeNull();
    expect(
      checkSessions(
        [
          { start: "09:00", end: "11:00", fullDay: false },
          { start: "10:00", end: "12:00", fullDay: false },
        ],
        "2026-12-10",
        past,
      ).problem,
    ).toMatch(/overlap/);
    // Touching sessions do not overlap.
    expect(
      checkSessions(
        [
          { start: "09:00", end: "10:00", fullDay: false },
          { start: "10:00", end: "11:00", fullDay: false },
        ],
        "2026-12-10",
        past,
      ).problem,
    ).toBeNull();
    expect(
      checkSessions(
        [
          { start: "00:00", end: "00:00", fullDay: true },
          { start: "00:00", end: "01:00", fullDay: false },
        ],
        "2026-12-10",
        past,
      ).problem,
    ).not.toBeNull();
  });

  it("refuses a session ending after now, also an overnight session ending tomorrow", () => {
    const now = { date: "2026-12-20", minute: 10 * 60 };
    expect(
      checkSessions(
        [{ start: "09:00", end: "10:00", fullDay: false }],
        "2026-12-20",
        now,
      ).problem,
    ).toBeNull();
    expect(
      checkSessions(
        [{ start: "09:00", end: "10:01", fullDay: false }],
        "2026-12-20",
        now,
      ).problem,
    ).toMatch(/future/);
    expect(
      checkSessions(
        [{ start: "22:00", end: "11:00", fullDay: false }],
        "2026-12-19",
        now,
      ).problem,
    ).toMatch(/future/);
    expect(
      checkSessions(
        [{ start: "22:00", end: "09:00", fullDay: false }],
        "2026-12-19",
        now,
      ).problem,
    ).toBeNull();
  });
});
