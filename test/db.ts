// Per-test database reset. Verifies the connected database is chronexa_test
// before truncating, then restores the seed roles.
import { db, pool } from "@/db";
import { role, rolePermission } from "@/server/modules/access/schema";
import { DEFAULT_ROLES } from "@/server/modules/access/defaults";
import { assertConnectedToTestDatabase } from "./test-database";

export async function resetDatabase(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Checked on the same connection, inside the transaction that truncates.
    await assertConnectedToTestDatabase((q) => client.query(q));
    // Migration 0002 blocks TRUNCATE on the access tables with triggers.
    // Test-only bypass: replica mode skips user triggers for this transaction
    // only (SET LOCAL). It needs a superuser, which the local test database
    // has; the production runtime role cannot do this (docs/DATABASE.md).
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(`
      TRUNCATE TABLE "audit_log", "employee_invitation", "employee", "role_permission", "role",
        "module_setting", "session", "account", "verification", "user",
        "rate_limit"
      RESTART IDENTITY CASCADE`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  for (const r of DEFAULT_ROLES) {
    const [row] = await db
      .insert(role)
      .values({
        key: r.key,
        name: r.name,
        isProtected: r.isProtected,
        isSystem: r.isSystem,
        isActive: r.isActive,
      })
      .returning({ id: role.id });
    if (r.grants.length) {
      await db.insert(rolePermission).values(
        r.grants.map(([permissionKey, scope]) => ({
          roleId: row.id,
          permissionKey,
          scope,
        })),
      );
    }
  }
}
