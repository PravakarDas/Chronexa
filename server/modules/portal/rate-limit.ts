// Fixed-window limits of the portal, in portal_rate_limit (Better Auth prunes
// its own table after shorter windows). Keys never contain an email address;
// the database refuses any key with an "@".
import "server-only";
import { createHmac, hkdfSync } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "@/db";
import { portalRateLimit } from "./schema";

/**
 * A key for something personal (an email or IP address), as an HMAC. The
 * HMAC key is derived from BETTER_AUTH_SECRET with its own label, so it is
 * unrelated to every other use of that secret. Fails closed without it.
 */
export function portalRateKey(purpose: string, value: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "Portal rate limits need BETTER_AUTH_SECRET (at least 32 characters).",
    );
  }
  const key = hkdfSync(
    "sha256",
    secret,
    "chronexa-portal-rate-limit",
    "v1",
    32,
  );
  const mac = createHmac("sha256", Buffer.from(key)).update(value, "utf8");
  return `${purpose}:${mac.digest("hex")}`;
}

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
