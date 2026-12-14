import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AuditTable } from "@/features/access/components/audit-table";
import { EmployeesTable } from "@/features/access/components/employees-table";
import { PageHeader } from "@/features/access/components/page-header";
import { RoleStatusBadge, RoleTypeBadge } from "@/features/access/components/role-badges";
import { RoleEditor } from "@/features/access/components/role-editor";
import { RoleHeaderActions } from "@/features/access/components/role-header-actions";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { grantableKeys } from "@/server/core/authz/escalation";
import { isAppError } from "@/server/core/authz/errors";
import { appRegistry } from "@/server/core/registry";
import {
  changeableEmployees,
  listAssignableRoles,
  listRoleMembers,
} from "@/server/modules/access/assignment-service";
import { canSeeMemberCounts, getRole, roleCapabilities } from "@/server/modules/access/role-service";
import { listAuditEntries } from "@/server/modules/audit/service";

export const metadata: Metadata = { title: "Role" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function RolePage({ params }: { params: Promise<{ roleId: string }> }) {
  const { roleId } = await params;
  const { actor } = await requirePagePermission("roles.view");
  if (!UUID.test(roleId)) notFound();

  const role = await getRole(actor, roleId).catch((e) => {
    if (isAppError(e) && (e.code === "NOT_FOUND" || e.code === "VALIDATION")) notFound();
    throw e;
  });
  const cap = (await roleCapabilities(actor, [role]))[role.id];

  // Member lists and counts need employees.view at the All scope.
  const canSeeMembers = canSeeMemberCounts(actor);
  const members = canSeeMembers ? await listRoleMembers(actor, role.id) : null;
  const assignable = can(actor, "employees.assign_role") ? await listAssignableRoles(actor) : [];
  const changeable = members ? await changeableEmployees(actor, members.rows) : [];

  const canSeeHistory = can(actor, "audit.view");
  const history = canSeeHistory ? await listAuditEntries(actor, { relatedRoleId: role.id }) : null;

  const lockedReason = role.archivedAt
    ? "Archived roles cannot be edited. Restore the role first."
    : !cap.edit
      ? (cap.lockedReason ?? "You do not have permission to edit roles.")
      : null;

  return (
    <div className="space-y-4">
      <Link href="/admin/roles" className="text-sm text-muted-foreground hover:underline">
        ← Roles
      </Link>
      <PageHeader
        title={role.name}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <RoleTypeBadge isProtected={role.isProtected} isSystem={role.isSystem} />
            <RoleStatusBadge isActive={role.isActive} archivedAt={role.archivedAt} />
            {role.memberCount !== null && (
              <span className="text-sm" data-testid="role-member-count">
                {role.memberCount} employee{role.memberCount === 1 ? "" : "s"}
              </span>
            )}
          </span>
        }
      >
        <RoleHeaderActions
          role={{
            id: role.id,
            name: role.name,
            isActive: role.isActive,
            archivedAt: role.archivedAt,
            version: role.version,
            memberCount: role.memberCount,
          }}
          capabilities={cap}
        />
      </PageHeader>

      <Tabs defaultValue="permissions">
        <TabsList>
          <TabsTrigger value="permissions">Permissions</TabsTrigger>
          {members && <TabsTrigger value="members">Members ({members.total})</TabsTrigger>}
          {history && <TabsTrigger value="history">History</TabsTrigger>}
        </TabsList>
        <TabsContent value="permissions" className="mt-4">
          <RoleEditor
            key={`${role.id}:${role.version}`}
            view={appRegistry.toView()}
            grantable={grantableKeys(actor)}
            role={{
              id: role.id,
              name: role.name,
              description: role.description,
              version: role.version,
              isProtected: role.isProtected,
              grants: role.grants,
              obsoleteKeys: role.obsoleteKeys,
            }}
            lockedReason={lockedReason}
          />
        </TabsContent>
        {members && (
          <TabsContent value="members" className="mt-4 space-y-2">
            <EmployeesTable
              rows={members.rows}
              total={members.total}
              page={1}
              pageSize={members.pageSize}
              assignableRoles={assignable}
              changeable={changeable}
              navigable={false}
              currentUserId={actor.userId}
            />
            {members.total > members.rows.length && (
              <p className="text-sm text-muted-foreground">
                Showing {members.rows.length} of {members.total}.{" "}
                <Link href="/admin/employees" className="underline">
                  See all employees
                </Link>
              </p>
            )}
          </TabsContent>
        )}
        {history && (
          <TabsContent value="history" className="mt-4 space-y-2">
            <AuditTable
              rows={history.rows}
              total={history.total}
              page={1}
              pageSize={history.pageSize}
              filters={{ relatedRoleId: role.id }}
              canExport={false}
              navigable={false}
            />
            {history.scope === "own" && (
              <p className="text-sm text-muted-foreground">Only changes you made are shown.</p>
            )}
            {history.total > history.rows.length && (
              <p className="text-sm text-muted-foreground">
                Showing the newest {history.rows.length} of {history.total}.{" "}
                <Link href={`/admin/audit?relatedRoleId=${role.id}`} className="underline">
                  Open in the audit log
                </Link>
              </p>
            )}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
