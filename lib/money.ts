// Exact decimal arithmetic for money, FX rates and percentages, on BigInt
// (integers only: never a floating-point number). Pure: safe in client
// components and tests.
//
// A Dec is `units / 10^scale`. Values come from PostgreSQL numeric columns
// (strings such as "1500.0000") or validated input, and go back as strings.
// Rounding is half away from zero, the same as PostgreSQL round(numeric, n)
// (for positive amounts that is half up); a test compares both.

export interface Dec {
  units: bigint;
  scale: number;
}

// BigInt(n), not 0n: the project compiles to ES2017, which has no literals.
const B0 = BigInt(0);
const B2 = BigInt(2);
const B10 = BigInt(10);

const DEC_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/** Parses a plain decimal string ("12", "-0.5", "1500.0000"). Throws on anything else. */
export function dec(s: string): Dec {
  const m = DEC_RE.exec(s.trim());
  if (!m) throw new Error("Not a decimal number.");
  const frac = m[3] ?? "";
  const units = BigInt(m[2] + frac);
  return { units: m[1] ? -units : units, scale: frac.length };
}

const pow10 = (n: number) => B10 ** BigInt(n);

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const s = Math.max(a.scale, b.scale);
  return [a.units * pow10(s - a.scale), b.units * pow10(s - b.scale), s];
}

export function add(a: Dec, b: Dec): Dec {
  const [x, y, scale] = align(a, b);
  return { units: x + y, scale };
}

export function sub(a: Dec, b: Dec): Dec {
  const [x, y, scale] = align(a, b);
  return { units: x - y, scale };
}

export function mul(a: Dec, b: Dec): Dec {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

export function cmp(a: Dec, b: Dec): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export const ZERO: Dec = { units: B0, scale: 0 };

export function isZero(a: Dec): boolean {
  return a.units === B0;
}

/** Integer division rounded half away from zero. */
function divRoundHalfAway(n: bigint, d: bigint): bigint {
  if (d <= B0) throw new Error("Divisor must be positive.");
  const neg = n < B0;
  const abs = neg ? -n : n;
  const q = (abs * B2 + d) / (B2 * d);
  return neg ? -q : q;
}

/** `a` rounded to `places` decimals (half away from zero). */
export function round(a: Dec, places: number): Dec {
  if (a.scale <= places) {
    return { units: a.units * pow10(places - a.scale), scale: places };
  }
  return {
    units: divRoundHalfAway(a.units, pow10(a.scale - places)),
    scale: places,
  };
}

/** `a / divisor` (a positive integer), rounded to `places` decimals. */
export function divRound(a: Dec, divisor: bigint, places: number): Dec {
  // a.units / 10^a.scale / divisor = (a.units * 10^places) / (10^a.scale * divisor) / 10^places
  return {
    units: divRoundHalfAway(a.units * pow10(places), pow10(a.scale) * divisor),
    scale: places,
  };
}

/** Exact string with exactly `places` decimals when given (must not lose digits). */
export function str(a: Dec, places?: number): string {
  const v = places === undefined ? a : round(a, places);
  if (places !== undefined && cmp(v, a) !== 0 && a.scale > places) {
    throw new Error("Formatting would round; round explicitly first.");
  }
  const neg = v.units < B0;
  const digits = (neg ? -v.units : v.units)
    .toString()
    .padStart(v.scale + 1, "0");
  const i = digits.slice(0, digits.length - v.scale);
  const f = digits.slice(digits.length - v.scale);
  return `${neg ? "-" : ""}${i}${v.scale > 0 ? `.${f}` : ""}`;
}

/** Sum of decimal strings (null entries are not allowed: decide missing first). */
export function sum(values: readonly string[]): Dec {
  return values.reduce((acc, v) => add(acc, dec(v)), ZERO);
}
