import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { Pager, Problem } from "@/features/finance/components/figures";
import { Filters } from "@/features/finance/components/filters";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { RecordPaymentButton } from "@/features/finance/components/ledger-forms";
import {
  TransactionsTable,
  labelIds,
} from "@/features/finance/components/transactions-table";
import { KIND_LABELS, href } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  attempt,
  readParams,
} from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { listTransactions } from "@/server/modules/finance/ledger-service";
import {
  financeChoices,
  financeLabels,
} from "@/server/modules/finance/options-service";

export const metadata: Metadata = { title: "Payments" };

export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireFinanceSection("payments");
  const requested = q.id("project");
  // A project the viewer cannot see has no name here and is not applied.
  const project = requested
    ? (await financeLabels(actor, { projects: [requested] })).projects[requested]
    : undefined;
  const filters = {
    project: project ? requested : undefined,
    kind: q.oneOf("kind", ["payment", "refund", "exemption"]),
    from: q.date("from"),
    to: q.date("to"),
    marketplace: q.id("marketplace"),
    method: q.id("method"),
    voided: q.oneOf("voided", ["include"]),
  };
  const page = q.page();
  const [list, choices] = await Promise.all([
    attempt(() =>
      listTransactions(actor, {
        projectId: filters.project,
        kind: filters.kind,
        from: filters.from,
        to: filters.to,
        marketplaceId: filters.marketplace,
        paymentMethodId: filters.method,
        includeVoided: filters.voided === "include",
        page,
      }),
    ),
    financeChoices(actor, true),
  ]);
  const link = (p: number) => href("/finance/payments", { ...filters, page: p });

  return (
    <div className="space-y-4">
      <PageHeader
        title="Payments"
        description="Payments, refunds and exemptions, newest first."
      >
        {can(actor, "finance.record_payments") &&
          canField(actor, "finance", "revenue", "edit") &&
          canField(actor, "finance", "fees", "edit") && <RecordPaymentButton />}
      </PageHeader>
      <FinanceNav current="payments" sections={sections} />
      <Filters
        filters={[
          {
            type: "project",
            name: "project",
            label: "Project",
            value:
              project && requested ? { id: requested, label: project } : null,
          },
          {
            type: "choice",
            name: "kind",
            label: "Type",
            value: filters.kind ?? "",
            all: "Any type",
            options: Object.entries(KIND_LABELS).map(([value, label]) => ({
              value,
              label,
            })),
          },
          {
            type: "date",
            name: "from",
            label: "From",
            value: filters.from ?? "",
          },
          { type: "date", name: "to", label: "To", value: filters.to ?? "" },
          {
            type: "options",
            name: "marketplace",
            label: "Marketplace",
            value: filters.marketplace ?? "",
            options: choices.marketplaces,
          },
          {
            type: "options",
            name: "method",
            label: "Payment method",
            value: filters.method ?? "",
            options: choices.paymentMethods,
          },
          {
            type: "choice",
            name: "voided",
            label: "Voided records",
            value: filters.voided ?? "",
            all: "Hide voided",
            options: [{ value: "include", label: "Show voided" }],
          },
        ]}
      />
      {list.ok ? (
        <>
          <TransactionsTable
            rows={list.data.rows}
            labels={await financeLabels(actor, labelIds(list.data.rows))}
            empty="No records match."
          />
          <Pager
            previous={page > 1 ? link(page - 1) : null}
            next={list.data.hasMore ? link(page + 1) : null}
          />
        </>
      ) : (
        <Problem message={list.message} />
      )}
    </div>
  );
}
