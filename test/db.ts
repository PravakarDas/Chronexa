// Per-test database reset. Verifies the connected database is chronexa_test
// before truncating, then restores the seed roles.
import { db, pool } from "@/db";
import { role, rolePermission } from "@/server/modules/access/schema";
import { DEFAULT_ROLES } from "@/server/modules/access/defaults";
import { DEFAULT_PROJECT_STATUSES } from "@/server/modules/projects/constants";
import { DEFAULT_TASK_STATUSES } from "@/server/modules/tasks/constants";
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
      TRUNCATE TABLE "portal_rate_limit", "portal_session", "portal_login_token", "portal_access",
        "portal_identity", "audit_log", "employee_invitation", "employee", "role_permission", "role",
        "module_setting", "session", "account", "verification", "user",
        "rate_limit", "tag_commission_share", "tag_commission", "tag_commission_rule",
        "tag_developer", "tag_status_change", "tag", "time_entry_cost", "finance_cost_recalculation", "employee_cost_rate",
        "finance_transaction", "finance_fee_rule", "task_price", "project_rate_period",
        "project_finance", "finance_currency", "time_entry_session", "time_entry", "time_budget",
        "project_time_setting", "task_comment", "task_status_change", "task_dependency", "task_assignment",
        "task", "milestone", "task_status", "project_status_change", "project_zoho_application",
        "project_link", "project_pricing", "project_assignment", "project",
        "project_status", "client_contact", "client", "reference_item"
      RESTART IDENTITY CASCADE`);
    // Default project statuses (migration 0007), re-inserted in one
    // statement so the deferred status-set check sees all of them at commit.
    // RESTART IDENTITY above also restarts project_code_seq.
    await client.query(
      `INSERT INTO "project_status" ("label", "category", "color", "sort_order", "is_default")
       SELECT * FROM unnest($1::text[], $2::project_status_category[], $3::text[], $4::int[], $5::boolean[])`,
      [
        DEFAULT_PROJECT_STATUSES.map((s) => s.label),
        DEFAULT_PROJECT_STATUSES.map((s) => s.category),
        DEFAULT_PROJECT_STATUSES.map((s) => s.color),
        DEFAULT_PROJECT_STATUSES.map((s) => s.sortOrder),
        DEFAULT_PROJECT_STATUSES.map((s) => s.isDefault),
      ],
    );
    // Default task statuses (migration 0009), one statement for the same
    // reason. RESTART IDENTITY above also restarts task_code_seq.
    await client.query(
      `INSERT INTO "task_status" ("label", "category", "color", "sort_order", "is_default")
       SELECT * FROM unnest($1::text[], $2::project_status_category[], $3::text[], $4::int[], $5::boolean[])`,
      [
        DEFAULT_TASK_STATUSES.map((s) => s.label),
        DEFAULT_TASK_STATUSES.map((s) => s.category),
        DEFAULT_TASK_STATUSES.map((s) => s.color),
        DEFAULT_TASK_STATUSES.map((s) => s.sortOrder),
        DEFAULT_TASK_STATUSES.map((s) => s.isDefault),
      ],
    );
    // The ISO country list is preloaded by migration 0005 and is not
    // truncated; tests that deactivate countries are undone here. RESTART
    // IDENTITY above also restarts client_code_seq (owned by client.code).
    await client.query(
      `UPDATE "country" SET "is_active" = true, "version" = 1`,
    );
    // USD is seeded by migration 0014 and is always active.
    await client.query(
      `INSERT INTO "finance_currency" ("code") VALUES ('USD')`,
    );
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
