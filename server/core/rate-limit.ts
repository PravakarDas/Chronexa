// Fixed-window rate limiting for Chronexa's own public endpoints (the staff
// invitation endpoints). Stored in Better Auth's `rate_limit` table with a
// distinct key prefix ("chronexa:"), so limits survive restarts and are
// shared by every server process. One atomic upsert per request.
//
// Keys hold only the client IP and the endpoint name: no user data.
import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db";

export interface FixedWindowRule {
  /** Window length in seconds. */
  window: number;
  /** Requests allowed per window. */
  max: number;
}

/**
 * Counts one request for `bucket` and returns whether it is allowed. The
 * window starts with the first request and resets when it has elapsed.
 */
export async function consumeRateLimit(
  bucket: string,
  rule: FixedWindowRule,
  now: number = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const key = `chronexa:${bucket}`.slice(0, 500);
  const windowStart = now - rule.window * 1000;
  const result = await db.execute<{ count: number; last_request: string }>(sql`
    INSERT INTO "rate_limit" ("key", "count", "last_request")
    VALUES (${key}, 1, ${now})
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE WHEN "rate_limit"."last_request" <= ${windowStart}
                     THEN 1 ELSE "rate_limit"."count" + 1 END,
      "last_request" = CASE WHEN "rate_limit"."last_request" <= ${windowStart}
                     THEN ${now} ELSE "rate_limit"."last_request" END
    RETURNING "count", "last_request"`);
  const row = result.rows[0];
  const count = Number(row.count);
  const started = Number(row.last_request);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((started + rule.window * 1000 - now) / 1000),
  );
  return { allowed: count <= rule.max, retryAfterSeconds };
}
