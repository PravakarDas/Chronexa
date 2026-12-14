import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { RolesTable } from "@/features/access/components/roles-table";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { canSeeMemberCounts, listRoles, roleCapabilities } from "@/server/modules/access/role-service";

export const metadata: Metadata = { title: "Roles" };

export default async function RolesPage() {
  const { actor } = await requirePagePermission("roles.view");
  const roles = await listRoles(actor, { status: "all" });
  const capabilities = await roleCapabilities(actor, roles);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Roles"
        description="A role is a set of permissions. Each employee has exactly one role."
      />
      <RolesTable
        roles={roles}
        capabilities={capabilities}
        canCreate={can(actor, "roles.create")}
        showMemberCounts={canSeeMemberCounts(actor)}
      />
    </div>
  );
}
