// Runs once before all tests: recreates chronexa_test, applies every
// migration from scratch, and checks the migration's seed roles match
// server/modules/access/defaults.ts.
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { DEFAULT_ROLES } from "../server/modules/access/defaults";
import {
  TEST_DATABASE_NAME,
  assertConnectedToTestDatabase,
  loadEnv,
  requireTestDatabaseUrl,
} from "./test-database";

/** Drops, recreates and migrates chronexa_test after the safety checks. */
export async function prepareTestDatabase(): Promise<void> {
  loadEnv();
  const testUrl = requireTestDatabaseUrl();

  const maintenanceUrl = new URL(testUrl);
  maintenanceUrl.pathname = "/postgres";
  const admin = new Client({ connectionString: maintenanceUrl.toString() });
  await admin.connect();
  try {
    // Name verified by requireTestDatabaseUrl() and hardcoded here.
    await admin.query(
      `DROP DATABASE IF EXISTS "${TEST_DATABASE_NAME}" WITH (FORCE)`,
    );
    await admin.query(`CREATE DATABASE "${TEST_DATABASE_NAME}"`);
  } finally {
    await admin.end();
  }

  const client = new Client({ connectionString: testUrl });
  await client.connect();
  try {
    await assertConnectedToTestDatabase((q) => client.query(q));
    await migrate(drizzle({ client }), { migrationsFolder: "./db/migrations" });

    const { rows } = await client.query<{
      key: string;
      name: string;
      is_protected: boolean;
      is_system: boolean;
      is_active: boolean;
      grants: [string, string | null][] | null;
    }>(`
      select r.key, r.name, r.is_protected, r.is_system, r.is_active,
        (select json_agg(json_build_array(p.permission_key, p.scope) order by p.permission_key)
           from role_permission p where p.role_id = r.id) as grants
      from role r order by r.key`);
    const actual = rows.map((r) => ({
      key: r.key,
      name: r.name,
      isProtected: r.is_protected,
      isSystem: r.is_system,
      isActive: r.is_active,
      grants: r.grants ?? [],
    }));
    const expected = [...DEFAULT_ROLES]
      .map((r) => ({
        key: r.key,
        name: r.name,
        isProtected: r.isProtected,
        isSystem: r.isSystem,
        isActive: r.isActive,
        grants: [...r.grants]
          .map(([k, s]) => [k, s] as [string, string | null])
          .sort((a, b) => a[0].localeCompare(b[0])),
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(
        "Migration seed roles differ from DEFAULT_ROLES:\n" +
          JSON.stringify({ actual, expected }, null, 2),
      );
    }
  } finally {
    await client.end();
  }
}

export default async function globalSetup() {
  await prepareTestDatabase();
}
