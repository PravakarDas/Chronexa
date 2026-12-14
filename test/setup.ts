// Runs in every test file before its imports: route the app's db client to
// the verified test database.
import { afterAll } from "vitest";
import { loadEnv, requireTestDatabaseUrl } from "./test-database";

loadEnv();
process.env.DATABASE_URL = requireTestDatabaseUrl();

afterAll(async () => {
  const { pool } = await import("@/db");
  await pool.end();
  (globalThis as { chronexaPool?: unknown }).chronexaPool = undefined;
});
