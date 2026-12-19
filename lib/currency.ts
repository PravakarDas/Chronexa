// ISO 4217 currencies in current use, with their minor units (number of
// decimals). Pure data and exact string validation: safe in client
// components. Amounts are never converted to floating-point numbers; they
// stay decimal strings and are stored in PostgreSQL numeric columns.
//
// This is the only ISO list. Finance (finance_currency) stores just which of
// these codes are active for new financial records; it never copies the list.

export const CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  AED: 2,
  AFN: 2,
  ALL: 2,
  AMD: 2,
  AOA: 2,
  ARS: 2,
  AUD: 2,
  AWG: 2,
  AZN: 2,
  BAM: 2,
  BBD: 2,
  BDT: 2,
  BHD: 3,
  BIF: 0,
  BMD: 2,
  BND: 2,
  BOB: 2,
  BRL: 2,
  BSD: 2,
  BTN: 2,
  BWP: 2,
  BYN: 2,
  BZD: 2,
  CAD: 2,
  CDF: 2,
  CHF: 2,
  CLF: 4,
  CLP: 0,
  CNY: 2,
  COP: 2,
  CRC: 2,
  CUP: 2,
  CVE: 2,
  CZK: 2,
  DJF: 0,
  DKK: 2,
  DOP: 2,
  DZD: 2,
  EGP: 2,
  ERN: 2,
  ETB: 2,
  EUR: 2,
  FJD: 2,
  FKP: 2,
  GBP: 2,
  GEL: 2,
  GHS: 2,
  GIP: 2,
  GMD: 2,
  GNF: 0,
  GTQ: 2,
  GYD: 2,
  HKD: 2,
  HNL: 2,
  HTG: 2,
  HUF: 2,
  IDR: 2,
  ILS: 2,
  INR: 2,
  IQD: 3,
  IRR: 2,
  ISK: 0,
  JMD: 2,
  JOD: 3,
  JPY: 0,
  KES: 2,
  KGS: 2,
  KHR: 2,
  KMF: 0,
  KPW: 2,
  KRW: 0,
  KWD: 3,
  KYD: 2,
  KZT: 2,
  LAK: 2,
  LBP: 2,
  LKR: 2,
  LRD: 2,
  LSL: 2,
  LYD: 3,
  MAD: 2,
  MDL: 2,
  MGA: 2,
  MKD: 2,
  MMK: 2,
  MNT: 2,
  MOP: 2,
  MRU: 2,
  MUR: 2,
  MVR: 2,
  MWK: 2,
  MXN: 2,
  MYR: 2,
  MZN: 2,
  NAD: 2,
  NGN: 2,
  NIO: 2,
  NOK: 2,
  NPR: 2,
  NZD: 2,
  OMR: 3,
  PAB: 2,
  PEN: 2,
  PGK: 2,
  PHP: 2,
  PKR: 2,
  PLN: 2,
  PYG: 0,
  QAR: 2,
  RON: 2,
  RSD: 2,
  RUB: 2,
  RWF: 0,
  SAR: 2,
  SBD: 2,
  SCR: 2,
  SDG: 2,
  SEK: 2,
  SGD: 2,
  SHP: 2,
  SLE: 2,
  SOS: 2,
  SRD: 2,
  SSP: 2,
  STN: 2,
  SVC: 2,
  SYP: 2,
  SZL: 2,
  THB: 2,
  TJS: 2,
  TMT: 2,
  TND: 3,
  TOP: 2,
  TRY: 2,
  TTD: 2,
  TWD: 2,
  TZS: 2,
  UAH: 2,
  UGX: 0,
  USD: 2,
  UYU: 2,
  UYW: 4,
  UZS: 2,
  VED: 2,
  VES: 2,
  VND: 0,
  VUV: 0,
  WST: 2,
  XAF: 0,
  XCD: 2,
  XCG: 2,
  XOF: 0,
  XPF: 0,
  YER: 2,
  ZAR: 2,
  ZMW: 2,
  ZWG: 2,
};

/** Company reporting currency and the default for new pricing. */
export const DEFAULT_CURRENCY = "USD";

export const CURRENCY_CODES: readonly string[] =
  Object.keys(CURRENCY_MINOR_UNITS).sort();

export function isCurrencyCode(v: unknown): v is string {
  return typeof v === "string" && Object.hasOwn(CURRENCY_MINOR_UNITS, v);
}

/** Largest number of integer digits a stored amount may have (numeric(19,4)). */
export const AMOUNT_MAX_INTEGER_DIGITS = 15;

export type AmountCheck =
  | { ok: true; value: string }
  | { ok: false; message: string };

/**
 * Validates a positive decimal amount for a currency, exactly as typed: no
 * rounding, no float conversion. Leading zeros are removed from the integer
 * part only; the fractional part is kept as entered.
 */
export function checkAmount(
  raw: string,
  currency: string,
  opts: { allowZero?: boolean } = {},
): AmountCheck {
  if (!isCurrencyCode(currency)) {
    return { ok: false, message: "Choose a valid currency." };
  }
  const s = raw.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) {
    return {
      ok: false,
      message:
        "Enter a positive amount using digits and an optional decimal point.",
    };
  }
  const intPart = m[1].replace(/^0+(?=\d)/, "");
  const frac = m[2] ?? "";
  const minor = CURRENCY_MINOR_UNITS[currency];
  if (frac.length > minor) {
    return {
      ok: false,
      message:
        minor === 0
          ? `${currency} amounts have no decimal places.`
          : `${currency} amounts have at most ${minor} decimal place${minor === 1 ? "" : "s"}.`,
    };
  }
  if (intPart.length > AMOUNT_MAX_INTEGER_DIGITS) {
    return { ok: false, message: "The amount is too large." };
  }
  if (!opts.allowZero && /^0+$/.test(intPart) && /^0*$/.test(frac)) {
    return { ok: false, message: "The amount must be greater than zero." };
  }
  return { ok: true, value: frac ? `${intPart}.${frac}` : intPart };
}

/**
 * Formats a stored decimal string for display with the currency's minor
 * units, without converting to a float (PostgreSQL returns numeric(19,4)
 * values with four decimals, e.g. "1500.0000").
 */
export function formatAmount(value: string, currency: string): string {
  const minor = CURRENCY_MINOR_UNITS[currency] ?? 4;
  const [i, f = ""] = value.split(".");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  // Stored values never have more decimals than the currency allows
  // (validated on write), so trailing digits beyond `minor` are zeros.
  const frac = f.padEnd(minor, "0").slice(0, minor);
  return `${currency} ${grouped}${minor > 0 ? `.${frac}` : ""}`;
}

/** Stored numeric → the value as originally entered (trailing zeros dropped). */
export function toInputAmount(value: string): string {
  const [i, f = ""] = value.split(".");
  const trimmed = f.replace(/0+$/, "");
  return trimmed ? `${i}.${trimmed}` : i;
}
