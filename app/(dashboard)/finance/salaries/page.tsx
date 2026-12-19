import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/features/access/components/page-header";
import {
  EmployeeChooser,
  SalaryButton,
  VoidSalaryButton,
} from "@/features/finance/components/admin-forms";
import {
  Amount,
  DataTable,
  Notice,
} from "@/features/finance/components/figures";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { exact, href } from "@/features/finance/lib/labels";
import { type SearchParams, readParams } from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { formatDate } from "@/features/projects/lib/format";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import {
  activeCurrencies,
  financeEmployee,
} from "@/server/modules/finance/options-service";
import { listSalaryPeriods } from "@/server/modules/finance/salary-service";

export const metadata: Metadata = { title: "Salaries" };

type Period = Awaited<ReturnType<typeof listSalaryPeriods>>[number];

export default async function SalariesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireFinanceSection("salaries");
  const id = q.id("employee");
  const employee = id ? await financeEmployee(actor, id) : null;
  const voided = q.text("voided") === "1";
  const canManage =
    can(actor, "finance.manage_salaries") &&
    canField(actor, "finance", "salary", "edit");
  const periods =
    id && employee
      ? await listSalaryPeriods(actor, {
          employeeUserId: id,
          includeVoided: voided,
        })
      : [];
  const currencies = canManage ? await activeCurrencies() : [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Salaries"
        description="The basis of developer costs. Personal information: shown only to people with salary access."
      >
        {canManage && id && employee && (
          <SalaryButton employeeUserId={id} currencies={currencies} />
        )}
      </PageHeader>
      <FinanceNav current="salaries" sections={sections} />
      <EmployeeChooser
        employee={id && employee ? { id, label: employee.name } : null}
      />
      {!id || !employee ? (
        <Notice>
          {id ? "Employee not found." : "Choose an employee to see their salary periods."}
        </Notice>
      ) : (
        <>
          {!employee.active && (
            <Notice>
              This employee is inactive. Their past work still has a cost.
            </Notice>
          )}
          <p className="text-sm">
            <Link
              href={href("/finance/salaries", {
                employee: id,
                voided: voided ? null : 1,
              })}
              className="underline"
            >
              {voided ? "Hide voided periods" : "Show voided periods"}
            </Link>
          </p>
          <DataTable
            label={`Salary periods of ${employee.name}`}
            rows={periods}
            rowKey={(p) => p.id!}
            empty="No salary period. The cost of this person's time is unknown, not zero."
            columns={[
              {
                header: "From",
                cell: (p) => (
                  <span className="flex items-center gap-2 whitespace-nowrap">
                    {formatDate(p.salaryEffectiveFrom)}
                    {p.voided && <Badge variant="outline">Voided</Badge>}
                  </span>
                ),
              },
              {
                header: "Monthly salary",
                right: true,
                cell: (p) => (
                  <Amount value={p.monthlySalary} currency={p.salaryCurrency} />
                ),
              },
              {
                header: "Rate to USD",
                right: true,
                cell: (p) => p.salaryUsdRate && exact(p.salaryUsdRate),
              },
              {
                header: "Hours per month",
                right: true,
                cell: (p) =>
                  p.monthlyMinutes !== undefined &&
                  `${Math.floor(p.monthlyMinutes / 60)}:${String(p.monthlyMinutes % 60).padStart(2, "0")}`,
              },
              {
                header: "Cost per hour (USD)",
                right: true,
                cell: (p) => p.hourlyCostUsd && exact(p.hourlyCostUsd),
              },
              ...(voided
                ? [
                    {
                      header: "Void reason",
                      cell: (p: Period) => p.voidReason ?? "—",
                    },
                  ]
                : []),
              ...(canManage
                ? [
                    {
                      header: "Actions",
                      right: true,
                      cell: (p: Period) =>
                        !p.voided && (
                          <span className="inline-flex gap-2">
                            <SalaryButton
                              employeeUserId={id}
                              currencies={currencies}
                              period={{
                                id: p.id!,
                                version: p.version!,
                                effectiveFrom: p.salaryEffectiveFrom!,
                                monthlySalary: p.monthlySalary!,
                                salaryCurrency: p.salaryCurrency!,
                                monthlyMinutes: p.monthlyMinutes!,
                                salaryUsdRate: p.salaryUsdRate!,
                              }}
                            />
                            <VoidSalaryButton id={p.id!} version={p.version!} />
                          </span>
                        ),
                    },
                  ]
                : []),
            ]}
          />
        </>
      )}
    </div>
  );
}
