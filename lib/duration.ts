// Exact durations in whole minutes (AGENTS.md: time uses integer minutes).
// Pure functions, safe on the server and in client components.
//
// - Stored and summed values are always integers (minutes). Nothing here
//   uses floating-point arithmetic on a stored value.
// - Decimal hours must convert to whole minutes exactly: 1.25 h = 75 min,
//   0.1 h = 6 min; 0.01 h (0.6 min) is refused, never rounded.
// - Rounding happens only for display (formatDecimalHours: half up, away
//   from zero for negative differences), and never on a total that is later
//   summed again: sum minutes first, then format.

export const MINUTES_PER_HOUR = 60;
export const MINUTES_PER_DAY = 1440;

export type DurationParse =
  | { ok: true; minutes: number }
  | { ok: false; message: string };

const HM_RE = /^(\d{1,5}):([0-5]\d)$/;
const DECIMAL_RE = /^(\d{1,5})(?:\.(\d{1,4}))?\s*h?$/i;
const UNITS_RE = /^(?:(\d{1,5})\s*h)?\s*(?:(\d{1,7})\s*m(?:in)?)?$/i;

/** Largest value accepted by the parser (100,000 hours), before any limit. */
export const MAX_PARSED_MINUTES = 100_000 * MINUTES_PER_HOUR;

function checked(minutes: number): DurationParse {
  if (!Number.isSafeInteger(minutes) || minutes > MAX_PARSED_MINUTES) {
    return { ok: false, message: "This duration is too large." };
  }
  return { ok: true, minutes };
}

/**
 * Exact minutes of a decimal hour value given as digits ("1", "1.25",
 * "0.1"). Integer arithmetic only: hours = whole + frac / 10^d, so
 * minutes = (whole * 10^d + frac) * 60 / 10^d, which must divide exactly.
 */
export function decimalHoursToMinutes(
  whole: string,
  fraction = "",
): DurationParse {
  const scale = 10 ** fraction.length;
  const scaled = Number(whole) * scale + (fraction ? Number(fraction) : 0);
  const numerator = scaled * MINUTES_PER_HOUR;
  if (numerator % scale !== 0) {
    return {
      ok: false,
      message:
        "Decimal hours must convert to whole minutes (for example 1.25 or 0.5).",
    };
  }
  return checked(numerator / scale);
}

/**
 * Parses a duration typed by a person. Accepted forms:
 * - "h:mm"          → 1:30 = 90
 * - decimal hours   → 1.25 or 1.25h = 75 (must be whole minutes)
 * - units           → 1h 30m, 90m, 2h
 * Blank, negative and malformed values are refused. Zero is returned as 0;
 * callers decide whether zero is allowed (time entries refuse it, planned
 * hours accept an explicit 0).
 */
export function parseDuration(input: string): DurationParse {
  const s = input.trim();
  if (s === "") return { ok: false, message: "Enter a duration." };
  if (s.startsWith("-")) {
    return { ok: false, message: "A duration cannot be negative." };
  }
  const hm = HM_RE.exec(s);
  if (hm) return checked(Number(hm[1]) * MINUTES_PER_HOUR + Number(hm[2]));
  const dec = DECIMAL_RE.exec(s);
  if (dec) return decimalHoursToMinutes(dec[1], dec[2] ?? "");
  const units = UNITS_RE.exec(s);
  if (units && (units[1] !== undefined || units[2] !== undefined)) {
    return checked(
      Number(units[1] ?? 0) * MINUTES_PER_HOUR + Number(units[2] ?? 0),
    );
  }
  return {
    ok: false,
    message: "Enter a duration such as 1:30, 1.5 or 1h 30m.",
  };
}

/** Minutes as "h:mm" (no rounding: minutes are already whole). */
export function formatMinutes(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / MINUTES_PER_HOUR);
  const m = abs % MINUTES_PER_HOUR;
  return `${sign}${h}:${String(m).padStart(2, "0")}`;
}

/**
 * Minutes as decimal hours with `decimals` places (0–4), rounded half up
 * (away from zero for negative values) for display only. Integer
 * arithmetic: round(abs * 10^d / 60).
 */
export function formatDecimalHours(minutes: number, decimals = 2): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 4) {
    throw new RangeError("decimals must be an integer from 0 to 4");
  }
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(minutes);
  const scale = 10 ** decimals;
  // Half up: floor((2 * abs * scale + 60) / 120).
  const units = Math.floor(
    (2 * abs * scale + MINUTES_PER_HOUR) / (2 * MINUTES_PER_HOUR),
  );
  const whole = Math.floor(units / scale);
  const frac = units % scale;
  if (decimals === 0) return `${sign}${whole}`;
  return `${sign}${whole}.${String(frac).padStart(decimals, "0")}`;
}

/** Sum of integer minutes; refuses anything that is not a safe integer. */
export function sumMinutes(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) {
    if (!Number.isSafeInteger(v)) {
      throw new RangeError("Minutes must be whole numbers.");
    }
    total += v;
  }
  return total;
}

// ---------------------------------------------------------------- clock times

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" (24-hour) → minutes after midnight, or null when malformed. */
export function parseClockTime(value: string): number | null {
  const m = CLOCK_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * MINUTES_PER_HOUR + Number(m[2]);
}

export type SessionSpan =
  | { ok: true; startMinute: number; minutes: number; endsNextDay: boolean }
  | { ok: false; message: string };

/**
 * A work session typed as start and end clock times on the entry's work
 * date (BUSINESS_RULES "Timesheets"):
 * - end after start: the same day (09:00–11:30 = 150);
 * - end before start: the next day, an overnight session
 *   (22:00–02:00 = 240);
 * - end equal to start: refused, unless `fullDay` is chosen explicitly,
 *   which means exactly 24 hours (1,440) from the start;
 * - every session starts on the work date.
 */
export function sessionSpan(
  start: string,
  end: string,
  fullDay = false,
): SessionSpan {
  const s = parseClockTime(start);
  const e = parseClockTime(end);
  if (s === null) return { ok: false, message: "Enter a start time (HH:MM)." };
  if (e === null) return { ok: false, message: "Enter an end time (HH:MM)." };
  if (fullDay) {
    if (e !== s) {
      return {
        ok: false,
        message: "A full-day session ends at the same time as it starts.",
      };
    }
    return {
      ok: true,
      startMinute: s,
      minutes: MINUTES_PER_DAY,
      endsNextDay: true,
    };
  }
  if (e === s) {
    return {
      ok: false,
      message:
        "Start and end are the same time. Choose a full-day session explicitly for 24 hours.",
    };
  }
  if (e > s) {
    return { ok: true, startMinute: s, minutes: e - s, endsNextDay: false };
  }
  return {
    ok: true,
    startMinute: s,
    minutes: MINUTES_PER_DAY - s + e,
    endsNextDay: true,
  };
}

/** Half-open intervals [start, end) in any unit; touching ends do not overlap. */
export function intervalsOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
): boolean {
  return a.start < b.end && b.start < a.end;
}
