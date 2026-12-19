// Display labels and exact formatting for Finance, shared by Server and
// Client Components. Amounts stay decimal strings: never Number().
import { toInputAmount } from "@/lib/currency";
import type {
  IncompleteReason,
  LedgerWarning,
} from "@/server/modules/finance/constants";

export const REASON_LABELS: Readonly<Record<IncompleteReason, string>> = {
  price_not_set: "no agreed price or rate",
  billing_months_not_set: "billing months not set",
  task_price_missing: "a task has no price",
  currency_mismatch: "prices in different currencies",
  tasks_restricted: "your access does not cover every task",
  time_restricted: "your access does not cover the recorded time",
  pricing_restricted: "you cannot see the pricing",
  contract_rate_missing: "no contract USD rate",
  cost_missing: "costs not synchronised",
  cost_stale: "costs out of date",
  cost_unknown: "no salary period for some time",
  cost_not_allocated: "costs are not allocated here",
  revenue_restricted: "you cannot see revenue",
  fees_restricted: "you cannot see fees",
  costs_restricted: "you cannot see costs",
};

export const reasonText = (reasons: readonly IncompleteReason[]) =>
  [...new Set(reasons)].map((r) => REASON_LABELS[r]).join("; ");

export const WARNING_LABELS: Readonly<Record<LedgerWarning, string>> = {
  duplicate_reference:
    "An active payment with the same method and reference already exists.",
  overpayment: "This payment is more than the outstanding balance.",
};

export const KIND_LABELS = {
  payment: "Payment",
  refund: "Refund",
  exemption: "Exemption",
} as const;

/** A rate or percentage exactly as stored, without trailing zeros. */
export const exact = toInputAmount;

/** "2026-03" → "Mar 2026"; anything else unchanged. */
export function monthLabel(value: string): string {
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(value);
  if (!m) return value;
  return new Intl.DateTimeFormat("en-GB", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)));
}

type CostState = "current" | "missing" | "stale" | "unknown" | "unavailable";

/** One state for a cost figure: the first problem to fix, else current. */
export function costState(
  complete: boolean,
  reasons: readonly IncompleteReason[],
): CostState {
  if (reasons.includes("cost_missing")) return "missing";
  if (reasons.includes("cost_stale")) return "stale";
  if (reasons.includes("cost_unknown")) return "unknown";
  return complete ? "current" : "unavailable";
}

/** `base` with the given query parameters; empty values are left out. */
export function href(
  base: string,
  params: Record<string, string | number | null | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && v !== "") sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}
