import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import { RoleEditor } from "@/features/access/components/role-editor";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { grantableKeys } from "@/server/core/authz/escalation";
import { appRegistry } from "@/server/core/registry";

export const metadata: Metadata = { title: "New role" };

export default async function NewRolePage() {
  const { actor } = await requirePagePermission("roles.create");
  return (
    <div className="space-y-4">
      <Link href="/admin/roles" className="text-sm text-muted-foreground hover:underline">
        ← Roles
      </Link>
      <PageHeader
        title="New role"
        description="New roles start with no permissions. You can only grant permissions you hold yourself."
      />
      <RoleEditor view={appRegistry.toView()} grantable={grantableKeys(actor)} lockedReason={null} />
    </div>
  );
}
