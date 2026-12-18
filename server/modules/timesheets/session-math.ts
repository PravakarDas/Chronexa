// Pure session and duration rules for time entries (no database). Shared by
// the entry service and its tests. All values are whole minutes and exact
// instants; nothing is rounded.
import {
  companyLocalToInstant,
  companyTimeZone,
  instantToCompanyLocal,
} from "@/lib/company-time";
import { MINUTES_PER_DAY, parseClockTime, sessionSpan } from "@/lib/duration";
import { MAX_ENTRY_MINUTES } from "./constants";

export interface SessionInputLike {
  start: string;
  end: string;
  fullDay?: boolean;
}

export interface ComputedSession {
  startedAt: Date;
  endedAt: Date;
  minutes: number;
  endsNextDay: boolean;
}

export type SessionsResult =
  | { ok: true; sessions: ComputedSession[]; totalMinutes: number }
  | { ok: false; message: string; index?: number };

export const SESSION_OVERLAP_MESSAGE =
  "Work sessions of one entry cannot overlap.";
export const SESSION_TOTAL_MESSAGE =
  "The sessions of one entry must total at most 24 hours.";
export const SESSION_FUTURE_MESSAGE =
  "A work session cannot end in the future.";

/**
 * Turns typed sessions on `workDate` into exact instants (company
 * timezone), sorted by start. Refuses malformed times, equal start and end
 * without fullDay, overlaps inside the entry, a total over 24 hours and
 * sessions ending after `now` (strict: a session may end at `now`, never
 * later). Callers inside a write pass the transaction's now(), the clock
 * the 0013 session guard uses, so both refuse exactly the same sessions.
 * Touching sessions (one ends when the next starts) do not overlap.
 */
export function computeSessions(
  workDate: string,
  inputs: readonly SessionInputLike[],
  now: Date,
  timeZone: string = companyTimeZone(),
): SessionsResult {
  if (inputs.length === 0) {
    return { ok: false, message: "Add at least one work session." };
  }
  const out: ComputedSession[] = [];
  for (const [index, s] of inputs.entries()) {
    const span = sessionSpan(s.start, s.end, s.fullDay ?? false);
    if (!span.ok) return { ok: false, message: span.message, index };
    const startedAt = companyLocalToInstant(
      workDate,
      span.startMinute,
      timeZone,
    );
    const endedAt = new Date(startedAt.getTime() + span.minutes * 60_000);
    if (endedAt.getTime() > now.getTime()) {
      return { ok: false, message: SESSION_FUTURE_MESSAGE, index };
    }
    out.push({
      startedAt,
      endedAt,
      minutes: span.minutes,
      endsNextDay: span.endsNextDay,
    });
  }
  out.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  for (let i = 1; i < out.length; i += 1) {
    if (out[i].startedAt.getTime() < out[i - 1].endedAt.getTime()) {
      return { ok: false, message: SESSION_OVERLAP_MESSAGE };
    }
  }
  const totalMinutes = out.reduce((sum, s) => sum + s.minutes, 0);
  if (totalMinutes > MAX_ENTRY_MINUTES) {
    return { ok: false, message: SESSION_TOTAL_MESSAGE };
  }
  return { ok: true, sessions: out, totalMinutes };
}

/**
 * Stored sessions back to typed form (clock times on their company date),
 * used to move sessions to a corrected work date with the same clock times.
 */
export function toSessionInputs(
  sessions: readonly { startedAt: Date; endedAt: Date }[],
  timeZone: string = companyTimeZone(),
): SessionInputLike[] {
  return sessions.map((s) => {
    const minutes = Math.round(
      (s.endedAt.getTime() - s.startedAt.getTime()) / 60_000,
    );
    const start = instantToCompanyLocal(s.startedAt, timeZone).time;
    const startMinute = parseClockTime(start) ?? 0;
    const endMinute = (startMinute + minutes) % MINUTES_PER_DAY;
    const end = `${String(Math.floor(endMinute / 60)).padStart(2, "0")}:${String(endMinute % 60).padStart(2, "0")}`;
    return { start, end, fullDay: minutes === MINUTES_PER_DAY };
  });
}

/** Whether two session lists are the same instants (order-insensitive). */
export function sameSessions(
  a: readonly { startedAt: Date; endedAt: Date }[],
  b: readonly { startedAt: Date; endedAt: Date }[],
): boolean {
  if (a.length !== b.length) return false;
  const key = (s: { startedAt: Date; endedAt: Date }) =>
    `${s.startedAt.getTime()}-${s.endedAt.getTime()}`;
  const ka = a.map(key).sort();
  const kb = b.map(key).sort();
  return ka.every((k, i) => k === kb[i]);
}

export type BillingClass = "all" | "none" | "split";

export function billingClass(
  durationMinutes: number,
  billableMinutes: number,
): BillingClass {
  if (billableMinutes === durationMinutes) return "all";
  if (billableMinutes === 0) return "none";
  return "split";
}

export const BILLABLE_RANGE_MESSAGE =
  "Billable minutes must be between zero and the entry's duration.";
export const BILLING_SPLIT_NEEDS_VALUE_MESSAGE =
  "This entry has a partial billing split. Enter the billable minutes together with the new duration.";
export const BILLING_SPLIT_LOCKED_MESSAGE =
  "The duration of this entry can only be changed by someone who can edit billing.";

export type BillableResolution =
  | { ok: true; billableMinutes: number }
  | { ok: false; reason: "range" | "split_needs_value" | "split_locked" };

/**
 * The billable minutes of a new or changed entry (approved rules,
 * BUSINESS_RULES "Timesheets", billing):
 * - an explicit value (billing Edit only; checked by the caller) is used as
 *   given, within 0…duration;
 * - a new entry without one takes the project default: all billable or
 *   all non-billable;
 * - a changed duration keeps the classification: all billable stays all
 *   billable, all non-billable stays zero. A partial split is never
 *   changed silently: with billing Edit the new billable minutes must be
 *   given; with billing Read only the duration cannot change (the message
 *   names no value). Without billing Read a refusal would reveal that the
 *   entry is split, so the change goes through like any other and keeps
 *   the split's billable minutes, capped at the new duration. An unchanged
 *   duration keeps the stored minutes exactly.
 * - a move copies the stored billable minutes exactly (same duration).
 */
export function resolveBillable(args: {
  requested: number | null | undefined;
  newDuration: number;
  previous: { durationMinutes: number; billableMinutes: number } | null;
  defaultBillable: boolean;
  canEditBilling: boolean;
  canReadBilling: boolean;
}): BillableResolution {
  const {
    requested,
    newDuration,
    previous,
    defaultBillable,
    canEditBilling,
    canReadBilling,
  } = args;
  if (typeof requested === "number") {
    if (requested < 0 || requested > newDuration)
      return { ok: false, reason: "range" };
    return { ok: true, billableMinutes: requested };
  }
  if (previous === null) {
    return { ok: true, billableMinutes: defaultBillable ? newDuration : 0 };
  }
  if (previous.durationMinutes === newDuration) {
    return { ok: true, billableMinutes: previous.billableMinutes };
  }
  // requested === null on an update means "reapply the classification".
  switch (billingClass(previous.durationMinutes, previous.billableMinutes)) {
    case "all":
      return { ok: true, billableMinutes: newDuration };
    case "none":
      return { ok: true, billableMinutes: 0 };
    default:
      if (canEditBilling) return { ok: false, reason: "split_needs_value" };
      if (canReadBilling) return { ok: false, reason: "split_locked" };
      return {
        ok: true,
        billableMinutes: Math.min(previous.billableMinutes, newDuration),
      };
  }
}
