// Runs in every test file before its imports: route the app's db client to
// the verified test database.
import { afterAll } from "vitest";
import { loadEnv, requireTestDatabaseUrl } from "./test-database";

loadEnv();
process.env.DATABASE_URL = requireTestDatabaseUrl();
// Confirmation tokens (server/core/confirmation-token.ts) need a secret of
// at least 32 characters. Without one in the environment, tests use this
// synthetic, test-only value; a configured secret is never printed.
if ((process.env.BETTER_AUTH_SECRET ?? "").length < 32) {
  process.env.BETTER_AUTH_SECRET =
    "synthetic-test-only-secret-not-for-production-0001";
}

afterAll(async () => {
  const { pool } = await import("@/db");
  await pool.end();
  (globalThis as { chronexaPool?: unknown }).chronexaPool = undefined;
});
