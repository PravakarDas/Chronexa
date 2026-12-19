// Fixed-window limits of the portal, in portal_rate_limit (Better Auth prunes
// its own table after shorter windows). Keys never contain an email address;
// the database refuses any key with an "@".
import "server-only";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { portalRateLimit } from "./schema";

/**
 * Counts one request for `key` and returns whether it is allowed. Inside a
 * transaction the count is kept only if the transaction commits.
 */
export async function consumePortalRateLimit(
  tx: DbExecutor,
  key: string,
  rule: { windowSeconds: number; max: number },
): Promise<boolean> {
  const r = await tx.execute<{ count: number }>(sql`
    insert into ${portalRateLimit} as r (key, count, window_started_at, expires_at)
    values (${key}, 1, now(), now() + make_interval(secs => ${rule.windowSeconds}))
    on conflict (key) do update set
      count = case when r.expires_at <= now() then 1 else r.count + 1 end,
      window_started_at = case when r.expires_at <= now()
        then excluded.window_started_at else r.window_started_at end,
      expires_at = case when r.expires_at <= now()
        then excluded.expires_at else r.expires_at end
    returning r.count`);
  return Number(r.rows[0].count) <= rule.max;
}
