import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import { EmployeeForm } from "@/features/employees/components/employee-form";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listCreatableRoles } from "@/server/modules/employees/employee-service";

export const metadata: Metadata = { title: "New employee" };

export default async function NewEmployeePage() {
  // employees.create requires employees.invite: every new employee is invited.
  const { actor } = await requirePagePermission("employees.create");
  const roles = await listCreatableRoles(actor);

  return (
    <div className="space-y-6">
      <PageHeader
        title="New employee"
        description={
          <>
            The employee receives an email invitation to set their password. Public registration stays disabled.{" "}
            <Link href="/admin/employees" className="underline underline-offset-4">
              Back to employees
            </Link>
          </>
        }
      />
      <EmployeeForm mode="create" roles={roles} />
    </div>
  );
}
