import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/features/access/components/page-header";
import {
  AddFeeRuleButton,
  DeactivateFeeRuleButton,
} from "@/features/finance/components/admin-forms";
import { DataTable } from "@/features/finance/components/figures";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { exact } from "@/features/finance/lib/labels";
import { type SearchParams, readParams } from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { formatDate } from "@/features/projects/lib/format";
import { companyToday } from "@/lib/company-time";
import { formatAmount } from "@/lib/currency";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { listFeeRules } from "@/server/modules/finance/fee-service";
import {
  activeCurrencies,
  financeChoices,
  financeLabels,
} from "@/server/modules/finance/options-service";

export const metadata: Metadata = { title: "Fee rules" };

type Rule = Awaited<ReturnType<typeof listFeeRules>>[number];

export default async function FeeRulesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireFinanceSection("fees");
  const inactive = q.text("inactive") === "1";
  const canManage =
    can(actor, "finance.manage_fees") &&
    canField(actor, "finance", "fees", "edit");
  const rules = await listFeeRules(actor, { includeInactive: inactive });
  const labels = await financeLabels(actor, {
    projects: rules.map((r) => r.projectId),
    tasks: rules.map((r) => r.taskId),
    items: rules.flatMap((r) => [r.marketplaceId, r.paymentMethodId]),
  });
  const items = canManage ? await financeChoices(actor, false) : null;
  const choices = items
    ? {
        marketplaces: items.marketplaces,
        paymentMethods: items.paymentMethods,
        currencies: await activeCurrencies(),
        tasks: can(actor, "tasks.view"),
        today: companyToday(),
      }
    : null;

  /** Where the rule applies, narrowest first. */
  const applies = (r: Rule) =>
    [
      r.taskRestricted
        ? "A task you cannot see"
        : r.taskId && labels.tasks[r.taskId],
      r.projectId && labels.projects[r.projectId],
      r.marketplaceId && labels.items[r.marketplaceId],
      r.paymentMethodId && labels.items[r.paymentMethodId],
    ]
      .filter(Boolean)
      .join(" · ") ||
    // Without a marketplace or method on the payment, no rule of that kind applies.
    (r.kind === "marketplace"
      ? "Every payment with a marketplace"
      : "Every payment with a payment method");

  return (
    <div className="space-y-4">
      <PageHeader
        title="Fee rules"
        description="Default marketplace and processing fees for new payments."
      >
        {choices && <AddFeeRuleButton choices={choices} />}
      </PageHeader>
      <FinanceNav current="fees" sections={sections} />
      <div className="max-w-3xl space-y-1 text-sm text-muted-foreground">
        <p>
          One rule of each kind applies to a payment: a task rule first, then a
          project rule, then one for the marketplace or payment method, then the
          general one. At the same level, a rule that names the marketplace or
          method wins, and then the latest start date on or before the payment.
        </p>
        <p>
          Every payment keeps the fee it was recorded with. Later rules never
          change it.
        </p>
      </div>
      <p className="text-sm">
        <Link
          href={inactive ? "/finance/fees" : "/finance/fees?inactive=1"}
          className="underline"
        >
          {inactive ? "Hide deactivated rules" : "Show deactivated rules"}
        </Link>
      </p>
      <DataTable
        label="Fee rules"
        rows={rules}
        rowKey={(r) => r.id!}
        empty="No fee rules. Fees are 0 unless they are entered on the payment."
        columns={[
          {
            header: "Fee",
            cell: (r) =>
              r.kind === "marketplace" ? "Marketplace" : "Processing",
          },
          { header: "Applies to", cell: applies },
          {
            header: "Value",
            cell: (r) =>
              [
                r.percent && `${exact(r.percent)} %`,
                r.fixedAmount &&
                  r.fixedCurrency &&
                  formatAmount(r.fixedAmount, r.fixedCurrency),
              ]
                .filter(Boolean)
                .join(" + "),
          },
          {
            header: "Calculated on",
            cell: (r) =>
              r.basis === "gross"
                ? "Gross amount"
                : "Amount after the marketplace fee",
          },
          { header: "From", cell: (r) => formatDate(r.effectiveFrom) },
          {
            header: "Status",
            cell: (r) => (
              <Badge variant={r.active ? "secondary" : "outline"}>
                {r.active ? "Active" : "Deactivated"}
              </Badge>
            ),
          },
          ...(canManage
            ? [
                {
                  header: "Actions",
                  right: true,
                  cell: (r: Rule) =>
                    r.active && (
                      <DeactivateFeeRuleButton
                        id={r.id!}
                        version={r.version!}
                      />
                    ),
                },
              ]
            : []),
        ]}
      />
      {rules.length >= 500 && (
        <p className="text-sm text-muted-foreground">
          Only the first 500 rules are shown.
        </p>
      )}
    </div>
  );
}
