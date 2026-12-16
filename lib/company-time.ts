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
