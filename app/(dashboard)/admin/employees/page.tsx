import type { Metadata } from "next";
import { EmployeesTable } from "@/features/access/components/employees-table";
import { PageHeader } from "@/features/access/components/page-header";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import {
  changeableEmployees,
  listAssignableRoles,
  listEmployees,
} from "@/server/modules/access/assignment-service";

export const metadata: Metadata = { title: "Employees" };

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

  const data = await listEmployees(actor, { search, page: pageNum });
  const assignable = can(actor, "employees.assign_role") ? await listAssignableRoles(actor) : [];
  const changeable = await changeableEmployees(actor, data.rows);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employees"
        description={
          grant.scope === "own"
            ? "Your own access."
            : "Each employee's role. Employee records are managed in a later module."
        }
      />
      <EmployeesTable
        rows={data.rows}
        total={data.total}
        page={data.page}
        pageSize={data.pageSize}
        assignableRoles={assignable}
        changeable={changeable}
        currentUserId={actor.userId}
      />
    </div>
  );
}
