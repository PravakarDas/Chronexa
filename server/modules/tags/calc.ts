// Commission arithmetic: exact, in whole cents (lib/money.ts, BigInt).
import { dec, round, str } from "@/lib/money";

export interface Share {
  userId: string;
  amount: string;
}

/**
 * `amount` (USD, at most 2 decimals) divided equally; the remaining cents go
 * one each in employee id order, so the shares always add up to it. The
 * database checks the same rule at commit.
 */
export function splitEqually(
  amount: string,
  userIds: readonly string[],
): Share[] {
  const ids = [...new Set(userIds)].sort();
  if (ids.length === 0) throw new Error("A commission needs a developer.");
  const cents = round(dec(amount), 2).units;
  const n = BigInt(ids.length);
  const extra = Number(cents % n);
  return ids.map((userId, i) => ({
    userId,
    amount: str({
      units: cents / n + BigInt(i < extra ? 1 : 0),
      scale: 2,
    }),
  }));
}

/** The exact negative of a stored amount. */
export function negate(amount: string): string {
  const d = dec(amount);
  return str({ units: -d.units, scale: d.scale });
}
