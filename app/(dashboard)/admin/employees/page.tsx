import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { EmployeesTable } from "@/features/access/components/employees-table";
import { PageHeader } from "@/features/access/components/page-header";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import {
  changeableEmployees,
  listAssignableRoles,
  listEmployees,
  listRoleFilterOptions,
} from "@/server/modules/access/assignment-service";
import { EMPLOYEE_LIST_STATUSES, type EmployeeListStatus } from "@/server/modules/employees/validation";

export const metadata: Metadata = { title: "Employees" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

export default async function EmployeesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor, grant } = await requirePagePermission("employees.view");
  const pageNum = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const search = first(sp.q)?.slice(0, 100) || undefined;
  const statusParam = first(sp.status);
  const status = (EMPLOYEE_LIST_STATUSES as readonly string[]).includes(statusParam ?? "")
    ? (statusParam as EmployeeListStatus)
    : undefined;
  const roleParam = first(sp.role);
  const roleId = roleParam && UUID_RE.test(roleParam) ? roleParam : undefined;

  const data = await listEmployees(actor, { search, status, roleId, page: pageNum });
  const assignable = can(actor, "employees.assign_role") ? await listAssignableRoles(actor) : [];
  const changeable = await changeableEmployees(actor, data.rows);
  const roleOptions = grant.scope === "all" ? await listRoleFilterOptions(actor) : [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employees"
        description={grant.scope === "own" ? "Your own record." : "Staff accounts, their role and access status."}
      >
        {can(actor, "employees.create") && (
          <Button asChild>
            <Link href="/admin/employees/new">New employee</Link>
          </Button>
        )}
      </PageHeader>
      <EmployeesTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        assignableRoles={assignable}
        changeable={changeable}
        currentUserId={actor.userId}
        roleFilterOptions={roleOptions}
      />
    </div>
  );
}
