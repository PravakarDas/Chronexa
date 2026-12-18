// Session and billing rules (session-math.ts). Pure.
import { describe, expect, it } from "vitest";
import {
  SESSION_FUTURE_MESSAGE,
  SESSION_OVERLAP_MESSAGE,
  SESSION_TOTAL_MESSAGE,
  billingClass,
  computeSessions,
  resolveBillable,
  sameSessions,
  toSessionInputs,
} from "@/server/modules/timesheets/session-math";

const TZ = "Asia/Dhaka";
const LATER = new Date("2027-01-10T00:00:00Z");

describe("computeSessions", () => {
  it("computes exact instants and totals", () => {
    const r = computeSessions(
      "2026-12-10",
      [
        { start: "09:00", end: "11:30" },
        { start: "13:00", end: "14:00" },
      ],
      LATER,
      TZ,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.totalMinutes).toBe(210);
    expect(r.sessions[0].startedAt.toISOString()).toBe(
      "2026-12-10T03:00:00.000Z",
    );
    expect(r.sessions[0].endedAt.toISOString()).toBe(
      "2026-12-10T05:30:00.000Z",
    );
  });

  it("handles an overnight session (22:00–02:00 = 240)", () => {
    const r = computeSessions(
      "2026-12-10",
      [{ start: "22:00", end: "02:00" }],
      LATER,
      TZ,
    );
    expect(r.ok && r.totalMinutes).toBe(240);
    if (!r.ok) return;
    expect(r.sessions[0].endsNextDay).toBe(true);
    expect(r.sessions[0].endedAt.toISOString()).toBe(
      "2026-12-10T20:00:00.000Z",
    );
  });

  it("sorts by start and refuses overlaps; touching sessions are fine", () => {
    const touching = computeSessions(
      "2026-12-10",
      [
        { start: "10:00", end: "11:00" },
        { start: "09:00", end: "10:00" },
      ],
      LATER,
      TZ,
    );
    expect(touching.ok).toBe(true);
    if (touching.ok)
      expect(touching.sessions[0].startedAt.toISOString()).toBe(
        "2026-12-10T03:00:00.000Z",
      );
    const overlap = computeSessions(
      "2026-12-10",
      [
        { start: "09:00", end: "10:30" },
        { start: "10:00", end: "11:00" },
      ],
      LATER,
      TZ,
    );
    expect(overlap).toEqual({ ok: false, message: SESSION_OVERLAP_MESSAGE });
  });

  it("refuses an overnight session overlapping a morning session of the same entry", () => {
    const r = computeSessions(
      "2026-12-10",
      [
        { start: "22:00", end: "02:00" },
        { start: "23:00", end: "23:30" },
      ],
      LATER,
      TZ,
    );
    expect(r).toEqual({ ok: false, message: SESSION_OVERLAP_MESSAGE });
  });

  it("refuses equal times unless full day, and more than 24 hours in total", () => {
    expect(
      computeSessions(
        "2026-12-10",
        [{ start: "09:00", end: "09:00" }],
        LATER,
        TZ,
      ).ok,
    ).toBe(false);
    const full = computeSessions(
      "2026-12-10",
      [{ start: "00:00", end: "00:00", fullDay: true }],
      LATER,
      TZ,
    );
    expect(full.ok && full.totalMinutes).toBe(1440);
    const over = computeSessions(
      "2026-12-10",
      [
        { start: "06:00", end: "06:00", fullDay: true },
        { start: "01:00", end: "02:00" },
      ],
      LATER,
      TZ,
    );
    expect(over).toEqual({ ok: false, message: SESSION_TOTAL_MESSAGE });
  });

  it("refuses sessions that end more than five minutes in the future", () => {
    const now = new Date("2026-12-10T05:00:00Z"); // 11:00 in Dhaka
    expect(
      computeSessions("2026-12-10", [{ start: "09:00", end: "11:05" }], now, TZ)
        .ok,
    ).toBe(true);
    expect(
      computeSessions(
        "2026-12-10",
        [{ start: "09:00", end: "11:06" }],
        now,
        TZ,
      ),
    ).toMatchObject({
      ok: false,
      message: SESSION_FUTURE_MESSAGE,
    });
  });

  it("round-trips stored sessions to clock times", () => {
    const r = computeSessions(
      "2026-12-10",
      [
        { start: "22:00", end: "02:00" },
        { start: "08:15", end: "09:45" },
      ],
      LATER,
      TZ,
    );
    if (!r.ok) throw new Error(r.message);
    const back = toSessionInputs(r.sessions, TZ);
    expect(back).toEqual([
      { start: "08:15", end: "09:45", fullDay: false },
      { start: "22:00", end: "02:00", fullDay: false },
    ]);
    const again = computeSessions("2026-12-10", back, LATER, TZ);
    if (!again.ok) throw new Error(again.message);
    expect(sameSessions(r.sessions, again.sessions)).toBe(true);
  });
});

describe("resolveBillable", () => {
  const base = { defaultBillable: true, canEditBilling: false };

  it("a new entry takes the project default", () => {
    expect(
      resolveBillable({
        ...base,
        requested: undefined,
        newDuration: 60,
        previous: null,
      }),
    ).toEqual({
      ok: true,
      billableMinutes: 60,
    });
    expect(
      resolveBillable({
        ...base,
        defaultBillable: false,
        requested: undefined,
        newDuration: 60,
        previous: null,
      }),
    ).toEqual({ ok: true, billableMinutes: 0 });
  });

  it("an explicit value is used within range", () => {
    expect(
      resolveBillable({
        ...base,
        canEditBilling: true,
        requested: 30,
        newDuration: 60,
        previous: null,
      }),
    ).toEqual({ ok: true, billableMinutes: 30 });
    expect(
      resolveBillable({
        ...base,
        canEditBilling: true,
        requested: 61,
        newDuration: 60,
        previous: null,
      }),
    ).toEqual({ ok: false, reason: "range" });
  });

  it("a changed duration keeps all-billable and none-billable", () => {
    expect(
      resolveBillable({
        ...base,
        requested: undefined,
        newDuration: 90,
        previous: { durationMinutes: 60, billableMinutes: 60 },
      }),
    ).toEqual({ ok: true, billableMinutes: 90 });
    expect(
      resolveBillable({
        ...base,
        requested: undefined,
        newDuration: 90,
        previous: { durationMinutes: 60, billableMinutes: 0 },
      }),
    ).toEqual({ ok: true, billableMinutes: 0 });
  });

  it("an unchanged duration keeps a split exactly", () => {
    expect(
      resolveBillable({
        ...base,
        requested: undefined,
        newDuration: 60,
        previous: { durationMinutes: 60, billableMinutes: 20 },
      }),
    ).toEqual({ ok: true, billableMinutes: 20 });
  });

  it("never changes a split silently", () => {
    expect(
      resolveBillable({
        ...base,
        canEditBilling: true,
        requested: undefined,
        newDuration: 90,
        previous: { durationMinutes: 60, billableMinutes: 20 },
      }),
    ).toEqual({ ok: false, reason: "split_needs_value" });
    expect(
      resolveBillable({
        ...base,
        requested: undefined,
        newDuration: 90,
        previous: { durationMinutes: 60, billableMinutes: 20 },
      }),
    ).toEqual({ ok: false, reason: "split_locked" });
  });

  it("classifies billing", () => {
    expect(billingClass(60, 60)).toBe("all");
    expect(billingClass(60, 0)).toBe("none");
    expect(billingClass(60, 1)).toBe("split");
  });
});
