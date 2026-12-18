// The company's business timezone, used for calendar dates such as "today"
// (default completion date, overdue deadlines). Timestamps are stored in
// UTC; only date-only business values depend on this zone.
//
// Configure with COMPANY_TIMEZONE (an IANA name). Default: Asia/Dhaka
// (docs/BUSINESS_RULES.md). Read on the server; client components receive
// the computed date from the server instead of reading the environment.

export const DEFAULT_COMPANY_TIMEZONE = "Asia/Dhaka";

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function companyTimeZone(): string {
  const configured = process.env.COMPANY_TIMEZONE?.trim();
  if (configured && isValidTimeZone(configured)) return configured;
  return DEFAULT_COMPANY_TIMEZONE;
}

/** The calendar date (YYYY-MM-DD) of `at` in the company timezone. */
export function companyDate(
  at: Date = new Date(),
  timeZone: string = companyTimeZone(),
): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

/** Today's date in the company timezone. */
export function companyToday(timeZone?: string): string {
  return companyDate(new Date(), timeZone);
}

/** Adds whole days to a YYYY-MM-DD date (calendar arithmetic, no timezone). */
export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- local times
// Timesheets (docs/BUSINESS_RULES.md "Timesheets"): work sessions are typed
// as local clock times on a company date and stored as exact UTC instants.

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/**
 * Offset of `timeZone` from UTC at the instant `at`, in whole minutes
 * (Asia/Dhaka: +360). Seconds in historical offsets are ignored.
 */
export function zoneOffsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
  );
  const atMinute = Math.floor(at.getTime() / 60_000) * 60_000;
  return Math.round((asUtc - atMinute) / 60_000);
}

/**
 * The UTC instant of a local wall-clock time (`minuteOfDay` minutes after
 * midnight, may exceed 1,440 for the next day) on `isoDate` in the company
 * timezone. Two passes settle a daylight-saving offset change; Asia/Dhaka
 * has none.
 */
export function companyLocalToInstant(
  isoDate: string,
  minuteOfDay: number,
  timeZone: string = companyTimeZone(),
): Date {
  const m = ISO_DATE_RE.exec(isoDate);
  if (!m || !isIsoDate(isoDate)) throw new RangeError("Invalid date");
  if (!Number.isSafeInteger(minuteOfDay) || minuteOfDay < 0) {
    throw new RangeError("Invalid minute of day");
  }
  const wall = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    0,
    minuteOfDay,
  );
  let instant = wall - zoneOffsetMinutes(new Date(wall), timeZone) * 60_000;
  instant = wall - zoneOffsetMinutes(new Date(instant), timeZone) * 60_000;
  return new Date(instant);
}

/** The company date and wall-clock time ("HH:MM") of an instant. */
export function instantToCompanyLocal(
  at: Date,
  timeZone: string = companyTimeZone(),
): { date: string; time: string } {
  const shifted = new Date(
    at.getTime() + zoneOffsetMinutes(at, timeZone) * 60_000,
  );
  const iso = shifted.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

/**
 * First day of the company week: Sunday (approved 2026-12-18, D11; the
 * Bangladesh working week). 0 = Sunday … 6 = Saturday.
 */
export const COMPANY_WEEK_START_DAY = 0;

/** Day of the week of a YYYY-MM-DD date (0 = Sunday). */
export function dayOfWeek(isoDate: string): number {
  return new Date(`${isoDate}T00:00:00Z`).getUTCDay();
}

/** The first day (Sunday) of the company week containing `isoDate`. */
export function weekStartOf(isoDate: string): string {
  const back = (dayOfWeek(isoDate) - COMPANY_WEEK_START_DAY + 7) % 7;
  return addDays(isoDate, -back);
}

/** The seven dates of the company week starting at `weekStart`. */
export function weekDates(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

/** Whole days from `from` to `to` (both YYYY-MM-DD); negative if earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000,
  );
}
