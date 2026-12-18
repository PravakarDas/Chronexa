// Pure helpers for the timesheet pages, safe in Server and Client
// Components. Minutes are whole numbers; nothing here rounds a stored value.
// The server re-validates everything (lib/duration, session-math).
import { daysBetween } from "@/lib/company-time";
import {
  MINUTES_PER_DAY,
  formatMinutes,
  intervalsOverlap,
  sessionSpan,
} from "@/lib/duration";
import { MAX_ENTRY_MINUTES } from "@/server/modules/timesheets/constants";

export { formatMinutes };

/** Minutes as "7:30 h" for tables and totals. */
export const hours = (minutes: number) => `${formatMinutes(minutes)} h`;

/**
 * Whole hours and minutes typed in two fields → minutes, or a message.
 * Only digits are accepted (no decimals, so nothing is ever rounded).
 */
export function hoursMinutes(
  h: string,
  m: string,
  { min = 1, max = MAX_ENTRY_MINUTES }: { min?: number; max?: number } = {},
): { ok: true; minutes: number } | { ok: false; message: string } {
  const hs = h.trim() === "" ? "0" : h.trim();
  const ms = m.trim() === "" ? "0" : m.trim();
  if (!/^\d{1,6}$/.test(hs) || !/^\d{1,2}$/.test(ms)) {
    return { ok: false, message: "Enter whole hours and minutes." };
  }
  const mm = Number(ms);
  if (mm > 59) return { ok: false, message: "Minutes must be 0 to 59." };
  const minutes = Number(hs) * 60 + mm;
  if (minutes < min) {
    return {
      ok: false,
      message: min === 1 ? "Enter at least 1 minute." : "Enter a value.",
    };
  }
  if (minutes > max) {
    return {
      ok: false,
      message:
        max === MAX_ENTRY_MINUTES
          ? "At most 24 hours."
          : "The value is too large.",
    };
  }
  return { ok: true, minutes };
}

/** Minutes → the two field values ("7", "30"). */
export function splitMinutes(minutes: number | null | undefined) {
  if (minutes == null) return { h: "", m: "" };
  return { h: String(Math.floor(minutes / 60)), m: String(minutes % 60) };
}

export interface SessionDraft {
  start: string;
  end: string;
  fullDay: boolean;
}

export interface SessionsCheck {
  /** Per row: minutes and whether it ends the next day, or a message. */
  rows: ({ minutes: number; endsNextDay: boolean } | { message: string })[];
  total: number | null;
  problem: string | null;
}

/**
 * Checks sessions as the server will (session-math): each row valid, no
 * overlap within the entry, total at most 24 hours, and nothing ending
 * after `now` (company date and minute of day). The server decides.
 */
export function checkSessions(
  sessions: readonly SessionDraft[],
  workDate: string,
  now: { date: string; minute: number } | null,
): SessionsCheck {
  const rows: SessionsCheck["rows"] = [];
  const spans: { start: number; end: number }[] = [];
  for (const s of sessions) {
    const r = sessionSpan(s.start, s.end, s.fullDay);
    if (!r.ok) {
      rows.push({ message: r.message });
      continue;
    }
    rows.push({ minutes: r.minutes, endsNextDay: r.endsNextDay });
    spans.push({ start: r.startMinute, end: r.startMinute + r.minutes });
  }
  if (sessions.length === 0) {
    return { rows, total: null, problem: "Add at least one work session." };
  }
  if (spans.length !== sessions.length) {
    return { rows, total: null, problem: "Correct the sessions marked below." };
  }
  for (let i = 0; i < spans.length; i += 1) {
    for (let j = i + 1; j < spans.length; j += 1) {
      if (intervalsOverlap(spans[i], spans[j])) {
        return {
          rows,
          total: null,
          problem: "Sessions of one entry must not overlap.",
        };
      }
    }
  }
  const total = spans.reduce((a, s) => a + (s.end - s.start), 0);
  if (total > MAX_ENTRY_MINUTES) {
    return {
      rows,
      total,
      problem: "The sessions add up to more than 24 hours.",
    };
  }
  if (now) {
    const nowFromWorkDate =
      daysBetween(workDate, now.date) * MINUTES_PER_DAY + now.minute;
    if (spans.some((s) => s.end > nowFromWorkDate)) {
      return { rows, total, problem: "A session cannot end in the future." };
    }
  }
  return { rows, total, problem: null };
}

/** The current company date and minute of day, in the browser. */
export function companyNow(timeZone: string): { date: string; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minute: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

/** "Sun 13 Dec" for a YYYY-MM-DD date (no time-zone shift). */
export function dayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}
