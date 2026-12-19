// The Finance tab of a project (server-rendered). Every figure comes from
// the finance services for this viewer; operations appear only when the
// server offers them, and the services check again on save.
import Link from "next/link";
import type { ActivityRow } from "@/features/shared/components/activity-table";
import { ProjectPricing } from "@/features/projects/components/project-pricing";
import type { PricingData } from "@/features/projects/components/project-detail";
import { formatDate } from "@/features/projects/lib/format";
import { formatAmount } from "@/lib/currency";
import { changeFinancePricingAction } from "@/server/modules/finance/actions";
import type {
  IncompleteReason,
  SettlementStatus,
} from "@/server/modules/finance/constants";
import type {
  FinanceLabels,
  ProjectFinanceAccess,
} from "@/server/modules/finance/options-service";
import { exact, monthLabel, reasonText } from "../lib/labels";
import { SyncCostsButton } from "./admin-forms";
import {
  Amount,
  type CashFigures,
  CashGrid,
  CostBadge,
  DataTable,
  Figure,
  FigureGrid,
  Notice,
  Percent,
  Section,
  SettlementBadge,
} from "./figures";
import { FinanceActivity } from "./finance-activity";
import { RecordExemptionButton, RecordPaymentButton } from "./ledger-forms";
import {
  AddRateButton,
  BillingSettingsButton,
  VoidRateButton,
} from "./pricing-forms";
import { type TransactionRow, TransactionsTable } from "./transactions-table";

/** projectFinanceSummary(), or a projectReport() row (with costs and profit). */
export interface ProjectFigures extends CashFigures {
  contractCurrency?: string | null;
  billable?: boolean;
  complete?: boolean;
  reasons?: readonly IncompleteReason[];
  billingReview?: boolean;
  billedMonths?: number | null;
  billingStartMonth?: string | null;
  billingEndMonth?: string | null;
  financeVersion?: number | null;
  contractValue?: string | null;
  amountDue?: string | null;
  contractUsdRate?: string | null;
  contractValueUsd?: string | null;
  fxComparisonUsd?: string | null;
  settlementStatus?: SettlementStatus | null;
  settledTotal?: string;
  refundedTotal?: string;
  exemptedTotal?: string;
  outstanding?: string | null;
  credit?: string | null;
  contractMinusCostsUsd?: string | null;
  contractMarginPercent?: string | null;
}

/** Calculated from the pricing, not cash. In the contract currency. */
function ContractGrid({ f }: { f: ProjectFigures }) {
  const reasons = f.reasons ?? [];
  // Known only with the pricing; ledger totals are in this currency too.
  const currency = f.contractCurrency;
  const money = (value: string | null | undefined) =>
    value && !currency ? (
      // An amount is never shown without its currency.
      <Amount value={null} reasons={reasons} />
    ) : (
      <Amount
        value={value}
        currency={currency ?? undefined}
        reasons={reasons}
      />
    );
  return (
    <FigureGrid>
      <Figure label="Contract value" hint="Fixed and task-based pricing only">
        {f.complete && f.contractValue === null ? (
          <span className="text-muted-foreground">Does not apply</span>
        ) : (
          money(f.contractValue)
        )}
      </Figure>
      <Figure
        label="Calculated charges"
        hint={
          f.billedMonths !== null && f.billedMonths !== undefined
            ? `${f.billedMonths} billed ${f.billedMonths === 1 ? "month" : "months"}`
            : "What the contract charges so far"
        }
      >
        {money(f.amountDue)}
      </Figure>
      <Figure label="Credited payments">{money(f.settledTotal)}</Figure>
      <Figure label="Refunded">{money(f.refundedTotal)}</Figure>
      <Figure label="Exempted">{money(f.exemptedTotal)}</Figure>
      <Figure label="Outstanding" hint="Below zero means overpaid">
        {money(f.outstanding)}
      </Figure>
      <Figure label="Overpayment">
        {f.outstanding && f.credit === null ? "None" : money(f.credit)}
      </Figure>
      <Figure label="Value in USD" hint="At the contract rate, not cash">
        <Amount value={f.contractValueUsd} reasons={reasons} />
      </Figure>
      {f.costReasons && (
        <>
          <Figure
            label="Contract less costs"
            hint="Not final: not received cash"
          >
            <Amount
              value={f.contractMinusCostsUsd}
              reasons={[...reasons, ...f.costReasons]}
            />
          </Figure>
          <Figure label="Contract margin">
            <Percent value={f.contractMarginPercent} />
          </Figure>
        </>
      )}
      {f.fxComparisonUsd && (
        <Figure
          label="Exchange rate effect"
          hint="Received USD compared with the contract rate; not an accounting result"
        >
          <Amount value={f.fxComparisonUsd} />
        </Figure>
      )}
    </FigureGrid>
  );
}

export interface RateRow {
  id?: string;
  version?: number;
  rateKind?: "hourly_rate" | "monthly_amount";
  effectiveFrom?: string;
  rateAmount?: string;
  currencyCode?: string;
}

export function ProjectFinanceTab({
  project,
  figures: f,
  pricing,
  access,
  rates,
  transactions,
  labels,
  activity,
  today,
}: {
  project: { id: string; label: string };
  figures: ProjectFigures;
  /** null = not set; absent = the viewer cannot read it. */
  pricing: PricingData | null | undefined;
  access: ProjectFinanceAccess;
  rates: readonly RateRow[];
  transactions: { rows: readonly TransactionRow[]; hasMore: boolean };
  labels: FinanceLabels;
  activity: {
    rows: ActivityRow[];
    page: number;
    total: number;
    pageSize: number;
  } | null;
  today: string;
}) {
  const model = pricing?.pricingModel;
  const rateKind =
    model === "hourly"
      ? "hourly_rate"
      : model === "monthly"
        ? "monthly_amount"
        : null;
  return (
    <div className="space-y-8">
      {access.readOnlyReason && (
        <p
          role="status"
          className="rounded-md border border-dashed p-3 text-sm text-muted-foreground"
        >
          {access.readOnlyReason}
        </p>
      )}
      {f.billingReview && (
        <p
          role="alert"
          className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm"
        >
          This project was reopened. Monthly billing still ends at its last
          closing month until the billing months are reviewed.
        </p>
      )}

      <Section
        id="fin-contract"
        title="Contract"
        description={
          <>
            Calculated from the agreed pricing. These are not receipts.
            {f.complete === false && f.reasons && f.reasons.length > 0 && (
              <> Incomplete: {reasonText(f.reasons)}.</>
            )}
          </>
        }
        actions={<SettlementBadge status={f.settlementStatus} />}
      >
        {f.billable === false ? (
          <Notice>This project is priced as not billable.</Notice>
        ) : (
          <ContractGrid f={f} />
        )}
      </Section>

      <Section
        id="fin-cash"
        title="Cash"
        description="Money received and returned, in USD at each transaction's own rate."
        actions={
          <>
            {f.costReasons && (
              <CostBadge complete={f.costsComplete} reasons={f.costReasons} />
            )}
            {access.syncCosts && (
              <SyncCostsButton range={{ projectId: project.id }} />
            )}
          </>
        }
      >
        <CashGrid f={f} />
      </Section>

      <Section
        id="fin-payments"
        title="Payments, refunds and exemptions"
        actions={
          <>
            {access.recordPayments && f.billable !== false && (
              <RecordPaymentButton project={project} />
            )}
            {access.manageExemptions &&
              f.contractCurrency &&
              f.outstanding &&
              f.credit === null &&
              exact(f.outstanding) !== "0" && (
                <RecordExemptionButton
                  projectId={project.id}
                  currency={f.contractCurrency}
                  outstanding={f.outstanding}
                  today={today}
                />
              )}
          </>
        }
      >
        <TransactionsTable
          rows={transactions.rows}
          labels={labels}
          showProject={false}
          empty="No payments recorded yet."
        />
        <p className="text-right text-sm">
          <Link
            href={`/finance/payments?project=${project.id}&voided=include`}
            className="underline"
          >
            {transactions.hasMore
              ? "Open all records"
              : "Open with voided records"}
          </Link>
        </p>
      </Section>

      {pricing !== undefined && (
        <Section
          id="fin-pricing"
          title="Pricing"
          description="The project's single contract. Changing it here re-prices the calculated figures, never recorded payments."
        >
          <ProjectPricing
            key={pricing?.version ?? 0}
            projectId={project.id}
            pricing={pricing}
            canEdit={access.changeContract}
            save={changeFinancePricingAction}
          />
          {pricing && (model === "monthly" || pricing.currencyCode !== "USD") && (
            <div className="space-y-2">
              <FigureGrid>
                {model === "monthly" && (
                  <>
                    <Figure label="First billed month">
                      {f.billingStartMonth
                        ? monthLabel(f.billingStartMonth)
                        : "Not set"}
                    </Figure>
                    <Figure label="Last billed month">
                      {f.billingEndMonth
                        ? monthLabel(f.billingEndMonth)
                        : "Until the project closes"}
                    </Figure>
                  </>
                )}
                {pricing.currencyCode !== "USD" && (
                  <Figure label={`USD for 1 ${pricing.currencyCode}`}>
                    {f.contractUsdRate === undefined
                      ? "Restricted"
                      : f.contractUsdRate === null
                        ? "Not set"
                        : exact(f.contractUsdRate)}
                  </Figure>
                )}
              </FigureGrid>
              {access.managePricing && (
                <BillingSettingsButton
                  data={{
                    projectId: project.id,
                    version: f.financeVersion ?? null,
                    startMonth: f.billingStartMonth ?? null,
                    endMonth: f.billingEndMonth ?? null,
                    contractUsdRate: f.contractUsdRate ?? null,
                    currency: pricing.currencyCode,
                    monthly: model === "monthly",
                    review: f.billingReview ?? false,
                  }}
                />
              )}
            </div>
          )}
        </Section>
      )}

      {(rates.length > 0 || rateKind) && (
        <Section
          id="fin-rates"
          title="Rates over time"
          description="Before the first date, the rate in Pricing applies."
          actions={
            access.managePricing &&
            rateKind &&
            pricing && (
              <AddRateButton
                projectId={project.id}
                kind={rateKind}
                currency={pricing.currencyCode}
              />
            )
          }
        >
          <DataTable
            label="Rates over time"
            rows={rates}
            rowKey={(r) => r.id!}
            empty="No dated rates. The rate in Pricing applies to every date."
            columns={[
              { header: "From", cell: (r) => formatDate(r.effectiveFrom) },
              {
                header: "Type",
                cell: (r) =>
                  r.rateKind === "hourly_rate"
                    ? "Hourly rate"
                    : "Monthly amount",
              },
              {
                header: "Rate",
                right: true,
                cell: (r) =>
                  r.rateAmount && r.currencyCode ? (
                    formatAmount(r.rateAmount, r.currencyCode)
                  ) : (
                    <Amount value={undefined} />
                  ),
              },
              ...(access.managePricing
                ? [
                    {
                      header: "Actions",
                      right: true,
                      cell: (r: RateRow) => (
                        <VoidRateButton
                          id={r.id!}
                          version={r.version!}
                          from={formatDate(r.effectiveFrom)}
                        />
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </Section>
      )}

      {activity && (
        <Section id="fin-activity" title="Finance history">
          <FinanceActivity
            activity={activity}
            basePath={`/projects/${project.id}`}
          />
        </Section>
      )}
    </div>
  );
}
