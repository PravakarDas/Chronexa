// Pure financial rules shared by the services and the tests: per-currency
// amounts, FX rates, percentages, fees, USD conversion, task price roll-ups
// and hourly / monthly charges. Exact (lib/money.ts, BigInt): no float ever
// touches a value. Rounding is half away from zero (= half up for the
// positive amounts used here), the same as PostgreSQL round(numeric, n).
//
// Rounding boundaries (docs/plans/finance.md "Rounding"):
//   - recorded amounts: exactly as entered, in the currency's minor units;
//   - fees calculated from a rule: once, to the payment currency's minor units;
//   - USD values of a recorded amount or fee: once per value, to cents
//     (generated columns in the database use the same formula);
//   - totals: plain sums of those stored values (no further rounding);
//   - hourly and monthly charges: exact per entry/month, rounded once per
//     project total to the contract currency's minor units;
//   - developer costs: 10 decimals per entry (computed by the database, the
//     same expression as its guard), each shown total rounded once to cents;
//   - margins: once, to 2 decimals;
//   - task roll-ups: exact sums of entered prices (nothing to round).
import { CURRENCY_MINOR_UNITS, checkAmount } from "@/lib/currency";
import {
  type Dec,
  ZERO,
  add,
  cmp,
  dec,
  divRound,
  mul,
  round,
  str,
  sub,
} from "@/lib/money";
import {
  INCOMPLETE_REASONS as R,
  type IncompleteReason,
  RATE_MAX_DECIMALS,
  RATE_MAX_INTEGER_DIGITS,
} from "./constants";

export type Check =
  | { ok: true; value: string }
  | { ok: false; message: string };

/** An amount for `currency` (lib/currency.ts rules), optionally allowing 0. */
export function checkMoney(
  raw: string,
  currency: string,
  allowZero = false,
): Check {
  return checkAmount(raw, currency, { allowZero });
}

/**
 * A USD rate: USD per one unit of `currency`. Positive, at most 6 integer
 * digits and 12 decimals (numeric(18,12)); exactly 1 for USD.
 */
export function checkUsdRate(raw: string, currency: string): Check {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m)
    return {
      ok: false,
      message: "Enter a rate using digits and a decimal point.",
    };
  const intPart = m[1].replace(/^0+(?=\d)/, "");
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > RATE_MAX_DECIMALS) {
    return {
      ok: false,
      message: `A rate has at most ${RATE_MAX_DECIMALS} decimal places.`,
    };
  }
  if (intPart.length > RATE_MAX_INTEGER_DIGITS) {
    return { ok: false, message: "The rate is too large." };
  }
  const value = frac ? `${intPart}.${frac}` : intPart;
  if (cmp(dec(value), ZERO) <= 0) {
    return { ok: false, message: "The rate must be greater than zero." };
  }
  if (currency === "USD" && cmp(dec(value), dec("1")) !== 0) {
    return { ok: false, message: "USD amounts use a rate of exactly 1." };
  }
  return { ok: true, value };
}

/** A percentage from 0 to 100 with at most 4 decimals. */
export function checkPercent(raw: string): Check {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m)
    return {
      ok: false,
      message: "Enter a percentage using digits and a decimal point.",
    };
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > 4)
    return { ok: false, message: "A percentage has at most 4 decimal places." };
  const value = `${m[1].replace(/^0+(?=\d)/, "")}${frac ? `.${frac}` : ""}`;
  if (cmp(dec(value), dec("100")) > 0) {
    return { ok: false, message: "A percentage is at most 100." };
  }
  return { ok: true, value };
}

export const minorUnits = (currency: string) =>
  CURRENCY_MINOR_UNITS[currency] ?? 2;

/** USD value of an amount: round(amount × rate, 2), as the database does. */
export function toUsd(amount: string, usdRate: string): string {
  return str(round(mul(dec(amount), dec(usdRate)), 2));
}

/** Exact decimal string for display or storage (trailing zeros dropped). */
export function plain(d: Dec): string {
  const s = str(d);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

// ---------------------------------------------------------------- fees

export interface FeeRuleValues {
  basis: "gross" | "after_marketplace_fee";
  percent: string | null;
  fixedAmount: string | null;
  fixedCurrency: string | null;
}

/**
 * The fee a rule gives for a payment of `gross` in `currency`. The basis is
 * the gross amount, or the gross minus the ACTUAL marketplace fee (after
 * any manual correction). A fixed part in another currency than the payment
 * is never converted silently: the result is null and the fee must be
 * entered manually. Rounded once to the payment currency's minor units.
 */
export function feeFromRule(
  rule: FeeRuleValues,
  gross: string,
  marketplaceFee: string,
  currency: string,
): string | null {
  if (rule.fixedAmount !== null && rule.fixedCurrency !== currency) return null;
  const basis =
    rule.basis === "gross" ? dec(gross) : sub(dec(gross), dec(marketplaceFee));
  let fee: Dec = ZERO;
  if (rule.percent !== null) {
    fee = divRound(mul(basis, dec(rule.percent)), BigInt(100), 12);
  }
  if (rule.fixedAmount !== null) fee = add(fee, dec(rule.fixedAmount));
  const rounded = round(fee, minorUnits(currency));
  // Never more than the basis (a fixed fee on a tiny payment).
  const capped =
    cmp(rounded, basis) > 0 ? round(basis, minorUnits(currency)) : rounded;
  return plain(cmp(capped, ZERO) < 0 ? ZERO : capped);
}

// ---------------------------------------------------------------- task prices

export interface PricedTask {
  id: string;
  /** null when the parent is hidden, missing, or the task is top-level. */
  parentId: string | null;
  cancelled: boolean;
  /** null = not set; "0" = explicit zero. */
  price: string | null;
  currency: string | null;
}

export interface TaskRollup {
  /** null when nothing is priced (no tasks) or a value is unknown. */
  total: string | null;
  complete: boolean;
  reasons: ("task_price_missing" | "currency_mismatch" | "price_not_set")[];
  /** Per task: its own counted value (subtree included), null = unknown. */
  values: Map<string, string | null>;
}

/**
 * Task price roll-up over the viewer's tree (approved D6/D7):
 *  - an explicit price of a not cancelled task wins over everything below
 *    it (subtask prices are a breakdown, never added);
 *  - an unpriced (or cancelled) task counts the sum of its children;
 *  - a cancelled task's own price is excluded, its descendants still count;
 *  - a not cancelled leaf without a price is missing: the total is partial;
 *  - a price in another currency than the contract is never combined: it
 *    counts as missing (partial), and does not fall back to its children;
 *  - every non-cancelled priced task counts, completed or not;
 *  - only tasks that count can make the total partial: a missing or foreign
 *    price below an explicitly priced task changes nothing.
 * Hidden tasks are not in the input (the caller passes the viewer's tree;
 * a subtask of a hidden task arrives as top-level).
 */
export function rollupTaskPrices(
  tasks: readonly PricedTask[],
  contractCurrency: string,
): TaskRollup {
  const children = new Map<string | null, PricedTask[]>();
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    const parent = t.parentId && ids.has(t.parentId) ? t.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(t);
    children.set(parent, list);
  }
  const reasons = new Set<TaskRollup["reasons"][number]>();
  const values = new Map<string, string | null>();

  const visit = (
    t: PricedTask,
    depth: number,
    counted: boolean,
  ): Dec | null => {
    if (depth > 64) throw new Error("Task tree too deep.");
    const kids = children.get(t.id) ?? [];
    const ownPrice = !t.cancelled && t.price !== null;
    const kidValues = kids.map((k) =>
      visit(k, depth + 1, counted && !ownPrice),
    );
    let v: Dec | null;
    if (!t.cancelled && t.price !== null) {
      if (t.currency !== contractCurrency) {
        if (counted) reasons.add("currency_mismatch");
        v = null;
      } else {
        v = dec(t.price);
      }
    } else if (!t.cancelled && kids.length === 0) {
      if (counted) reasons.add("task_price_missing");
      v = null;
    } else {
      v = kidValues.some((k) => k === null)
        ? null
        : kidValues.reduce<Dec>((a, k) => add(a, k as Dec), ZERO);
    }
    values.set(t.id, v === null ? null : plain(v));
    return v;
  };

  const roots = children.get(null) ?? [];
  if (roots.length === 0) {
    return { total: null, complete: false, reasons: ["price_not_set"], values };
  }
  const rootValues = roots.map((r) => visit(r, 0, true));
  const unknown = rootValues.some((v) => v === null);
  return {
    total: unknown
      ? null
      : plain(rootValues.reduce<Dec>((a, v) => add(a, v as Dec), ZERO)),
    complete: !unknown && reasons.size === 0,
    reasons: [...reasons],
    values,
  };
}

/**
 * The sum of the known values (for display next to a partial total).
 * Never presented as the total.
 */
export function knownTaskTotal(
  r: TaskRollup,
  roots: readonly string[],
): string {
  let s: Dec = ZERO;
  for (const id of roots) {
    const v = r.values.get(id);
    if (v) s = add(s, dec(v));
  }
  return plain(s);
}

// ---------------------------------------------------------------- dated rates

export interface RatePeriod {
  effectiveFrom: string;
  amount: string;
}

/**
 * The rate on `date`: the period with the latest effective_from on or
 * before it, else the base rate (project_pricing); null when neither.
 */
export function rateOn(
  date: string,
  base: string | null,
  periods: readonly RatePeriod[],
): string | null {
  let best: RatePeriod | null = null;
  for (const p of periods) {
    if (
      p.effectiveFrom <= date &&
      (!best || p.effectiveFrom > best.effectiveFrom)
    ) {
      best = p;
    }
  }
  return best ? best.amount : base;
}

/**
 * Hourly charges: Σ billable minutes × rate on the work date ÷ 60, exact,
 * rounded once to the contract currency. null when a date has no rate.
 */
export function hourlyCharge(
  rows: readonly { workDate: string; billableMinutes: number }[],
  base: string | null,
  periods: readonly RatePeriod[],
  currency: string,
): string | null {
  let total: Dec = ZERO;
  for (const r of rows) {
    if (r.billableMinutes === 0) continue;
    const rate = rateOn(r.workDate, base, periods);
    if (rate === null) return null;
    total = add(
      total,
      mul(dec(rate), { units: BigInt(r.billableMinutes), scale: 0 }),
    );
  }
  return plain(divRound(total, BigInt(60), minorUnits(currency)));
}

/** First days of every month from `start` to `end` inclusive (YYYY-MM-01). */
export function monthsBetween(start: string, end: string): string[] {
  const out: string[] = [];
  let [y, m] = start.split("-").map(Number);
  const [ey, em] = end.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}-01`);
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
    if (out.length > 1200) throw new Error("Billing period too long.");
  }
  return out;
}

/** Monthly charges: Σ the amount in force on each billed month. */
export function monthlyCharge(
  months: readonly string[],
  base: string | null,
  periods: readonly RatePeriod[],
): string | null {
  let total: Dec = ZERO;
  for (const m of months) {
    const a = rateOn(m, base, periods);
    if (a === null) return null;
    total = add(total, dec(a));
  }
  return plain(total);
}

/**
 * The last billed month of a monthly project (D5, approved corrections):
 *  - an explicit end month wins (never beyond the current month);
 *  - a closed (completed or cancelled) project: its closing month;
 *  - an open project that was closed and reopened after the billing months
 *    were last confirmed: still the last closing month (billing is never
 *    extended by a reopening on its own), with `review` set until an
 *    authorised user confirms the billing months again;
 *  - otherwise the current month.
 * Months are YYYY-MM-01. Never prorated.
 */
export function lastBilledMonth(o: {
  explicitEnd: string | null;
  closedMonth: string | null;
  lastClosedMonthBeforeReopen: string | null;
  reopenedAfterConfirmation: boolean;
  currentMonth: string;
}): { month: string; review: boolean } {
  const cap = (m: string) => (m > o.currentMonth ? o.currentMonth : m);
  if (o.explicitEnd) return { month: cap(o.explicitEnd), review: false };
  if (o.closedMonth) return { month: cap(o.closedMonth), review: false };
  if (o.reopenedAfterConfirmation && o.lastClosedMonthBeforeReopen) {
    return { month: cap(o.lastClosedMonthBeforeReopen), review: true };
  }
  return { month: o.currentMonth, review: false };
}

/** a − b for decimal strings. */
export function minus(a: string, b: string): string {
  return plain(sub(dec(a), dec(b)));
}

/** Σ of decimal strings. */
export function total(values: readonly string[]): string {
  return plain(values.reduce<Dec>((acc, v) => add(acc, dec(v)), ZERO));
}

export function compare(a: string, b: string): -1 | 0 | 1 {
  return cmp(dec(a), dec(b));
}

// ---------------------------------------------------------------- costs and profit

/** Hourly cost in USD for display: salary × rate × 60 ÷ monthly minutes. */
export function hourlyCostUsd(
  monthlySalary: string,
  usdRate: string,
  monthlyMinutes: number,
): string {
  const usd = mul(dec(monthlySalary), dec(usdRate));
  return plain(divRound(mul(usd, dec("60")), BigInt(monthlyMinutes), 4));
}

/** Sum of cost snapshots of some time, and what is wrong with it. */
export interface CostSum {
  /** Exact sum of the known snapshots (10 decimals). */
  known: string;
  missing: boolean;
  stale: boolean;
  unknown: boolean;
}

export interface CostFigure {
  /** null unless every entry has a current, known cost. */
  labourCostUsd: string | null;
  complete: boolean;
  reasons: IncompleteReason[];
}

/** One figure from disjoint sums, rounded once to cents. No time = 0. */
export function costFigure(parts: readonly CostSum[]): CostFigure {
  const reasons: IncompleteReason[] = [];
  if (parts.some((p) => p.missing)) reasons.push(R.costMissing);
  if (parts.some((p) => p.stale)) reasons.push(R.costStale);
  if (parts.some((p) => p.unknown)) reasons.push(R.costUnknown);
  const complete = reasons.length === 0;
  return {
    labourCostUsd: complete
      ? plain(round(dec(total(parts.map((p) => p.known))), 2))
      : null,
    complete,
    reasons,
  };
}

/** part ÷ base in percent (2 decimals); null when the base is not positive. */
export function marginPercent(part: string, base: string): string | null {
  const p = dec(part);
  const b = dec(base);
  if (cmp(b, ZERO) <= 0) return null;
  // part/base = p.units × 10^b.scale ÷ (b.units × 10^p.scale)
  const scale = (n: number) => BigInt(10) ** BigInt(n);
  return plain(
    divRound(
      { units: p.units * BigInt(100) * scale(b.scale), scale: 0 },
      b.units * scale(p.scale),
      2,
    ),
  );
}

/**
 * Cost of every task's subtree over the viewer's tree: own time plus the
 * children's subtrees, each entry once (an entry belongs to one task).
 */
export function rollupTaskCosts(
  tasks: readonly { id: string; parentId: string | null }[],
  own: ReadonlyMap<string, CostSum>,
): Map<string, CostSum[]> {
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    if (t.parentId)
      children.set(t.parentId, [...(children.get(t.parentId) ?? []), t.id]);
  }
  const out = new Map<string, CostSum[]>();
  const visit = (id: string, depth: number): CostSum[] => {
    const done = out.get(id);
    if (done) return done;
    if (depth > 64) throw new Error("Task tree too deep.");
    const mine = own.get(id);
    const parts = [
      ...(mine ? [mine] : []),
      ...(children.get(id) ?? []).flatMap((c) => visit(c, depth + 1)),
    ];
    out.set(id, parts);
    return parts;
  };
  for (const t of tasks) visit(t.id, 0);
  return out;
}
