// Phase 13.1: no existing role gains a portal or publishing permission, and
// the module stays off until someone with modules.manage switches it on.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { can } from "@/server/core/authz/authorize";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { employeeWith } from "@/server/modules/clients/tests/helpers";
import { actorOf, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";

const PORTAL = [
  "portal.view",
  "portal.manage_access",
  "portal.revoke_sessions",
];
const PUBLISHING = [
  "projects.manage_visibility",
  "tasks.manage_visibility",
  "tasks.manage_milestone_visibility",
  "tasks.manage_client_notes",
];

let ctx: Awaited<ReturnType<typeof setupAccess>>;
beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const held = (actor: Parameters<typeof can>[0]) =>
  [...PORTAL, ...PUBLISHING].filter((k) => can(actor, k));

describe("portal and publishing permissions", () => {
  it("are stored for no seeded role and implied by no existing permission", async () => {
    const { rows } = await pool.query(
      "select permission_key from role_permission where permission_key = any($1)",
      [[...PORTAL, ...PUBLISHING]],
    );
    expect(rows).toEqual([]);
    // Today's publishers: they keep their permissions and gain nothing.
    const editor = await employeeWith([
      ["clients.view", "all"],
      ["projects.view", "all"],
      ["projects.update", null],
      ["tasks.view", "all"],
      ["tasks.update", null],
      ["tasks.manage_milestones", null],
    ]);
    await setModuleEnabled(ctx.superAdmin, {
      moduleKey: "portal",
      enabled: true,
    });
    for (const userId of [
      ctx.users.admin.id,
      ctx.users.manager.id,
      ctx.users.developer.id,
      editor.user.id,
    ]) {
      expect(held(await actorOf(userId))).toEqual([]);
    }
  });

  it("are implicit for Super Admin, portal ones only while the module is on", async () => {
    expect(held(ctx.superAdmin)).toEqual(PUBLISHING);
    // The default Admin role can still switch optional modules on.
    await setModuleEnabled(ctx.admin, { moduleKey: "portal", enabled: true });
    expect(held(await actorOf(ctx.users.superAdmin.id))).toEqual([
      ...PORTAL,
      ...PUBLISHING,
    ]);
  });

  it("need their prerequisites", async () => {
    await setModuleEnabled(ctx.superAdmin, {
      moduleKey: "portal",
      enabled: true,
    });
    const bare = await employeeWith([
      ["portal.manage_access", null],
      ["portal.revoke_sessions", null],
      ["projects.manage_visibility", null],
      ["tasks.view", "all"],
      ["tasks.manage_visibility", null],
      ["tasks.manage_milestone_visibility", null],
    ]);
    expect(held(bare.actor)).toEqual(["tasks.manage_visibility"]);
  });
});
