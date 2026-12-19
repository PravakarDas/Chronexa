import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  CASH_COLUMNS,
  CashGrid,
  DataTable,
  Notice,
  Problem,
  ScopeNotice,
  Section,
} from "@/features/finance/components/figures";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { monthLabel, reasonText } from "@/features/finance/lib/labels";
import { attempt } from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { companyToday } from "@/lib/company-time";
import { balanceReport, cashReport } from "@/server/modules/finance/report-service";

type CashRow = Awaited<ReturnType<typeof cashReport>>["rows"][number];
type BalanceRow = Awaited<ReturnType<typeof balanceReport>>["rows"][number];

export const metadata: Metadata = { title: "Finance" };

export default async function FinancePage() {
  const { actor, sections } = await requireFinanceSection("payments");
  const today = companyToday();
  const year = today.slice(0, 4);
  const range = { from: `${year}-01-01`, to: today };
  const [whole, months, balances] = await Promise.all([
    sections.reports ? cashReport(actor, { groupBy: "year", ...range }) : null,
    sections.reports ? cashReport(actor, { groupBy: "month", ...range }) : null,
    sections.balances ? attempt(() => balanceReport(actor)) : null,
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Finance"
        description="Payments, contract figures, costs and profit of the projects you can see."
      />
      <FinanceNav current="overview" sections={sections} />
      {!whole || !months ? (
        <Notice>
          Your role does not include finance reports. Open{" "}
          <Link href="/finance/payments" className="underline">
            Payments
          </Link>{" "}
          to see recorded payments.
        </Notice>
      ) : (
        <>
          <ScopeNotice companyWide={whole.companyWide} />
          <Section
            id="cash"
            title={`Cash in ${year}`}
            description="Money received and returned this year, in USD. Payments count on their date and costs on the work date, so profit is an estimate."
          >
            {whole.rows[0] ? (
              <CashGrid
                f={whole.rows[0]}
                profitLabel="Cash profit (estimate)"
              />
            ) : (
              <Notice>No payments, refunds or recorded time this year.</Notice>
            )}
            {months.rows.length > 0 && (
              <DataTable<CashRow>
                label={`Cash by month in ${year}`}
                columns={[
                  {
                    header: "Month",
                    cell: (r) =>
                      monthLabel(r.key ?? ""),
                  },
                  ...CASH_COLUMNS,
                ]}
                rows={months.rows}
                rowKey={(r) => r.key ?? ""}
                empty=""
              />
            )}
          </Section>
          {balances && (
            <Section
              id="contracts"
              title="Contracts and balances now"
              description="Calculated from the agreed pricing, not receipts. Each contract currency is separate and nothing is converted."
              actions={
                <>
                  <Link
                    href="/finance/reports?report=projects&balance=outstanding"
                    className="text-sm underline"
                  >
                    Outstanding
                  </Link>
                  <Link
                    href="/finance/reports?report=projects&balance=overpaid"
                    className="text-sm underline"
                  >
                    Overpaid
                  </Link>
                </>
              }
            >
              {balances.ok ? (
                <>
                  {!balances.data.complete && (
                    <Notice>
                      Partial: projects whose balance is not known are left out
                      {balances.data.reasons.length > 0 &&
                        ` (${reasonText(balances.data.reasons)})`}
                      .
                    </Notice>
                  )}
                  <DataTable
                    label="Contracts and balances by currency"
                    rows={balances.data.rows}
                    rowKey={(r) => r.contractCurrency}
                    empty="No project has a known balance yet."
                    columns={[
                      { header: "Currency", cell: (r) => r.contractCurrency },
                      {
                        header: "Contract value (fixed and task-based)",
                        right: true,
                        cell: (r) =>
                          r.contractValue === null ? (
                            <span className="text-muted-foreground">
                              Does not apply
                            </span>
                          ) : (
                            <Amount
                              value={r.contractValue}
                              currency={r.contractCurrency}
                            />
                          ),
                      },
                      ...(
                        [
                          ["Calculated charges", "amountDue"],
                          ["Outstanding", "outstanding"],
                          ["Overpayments", "credit"],
                        ] as const
                      ).map(([header, key]) => ({
                        header,
                        right: true,
                        cell: (r: BalanceRow) => (
                          <Amount value={r[key]} currency={r.contractCurrency} />
                        ),
                      })),
                    ]}
                  />
                </>
              ) : (
                <Problem message={balances.message} />
              )}
            </Section>
          )}
        </>
      )}
    </div>
  );
}
