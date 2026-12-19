import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { formatDate } from "@/features/projects/lib/format";
import type { listTransactions } from "@/server/modules/finance/ledger-service";
import type { FinanceLabels } from "@/server/modules/finance/options-service";
import { KIND_LABELS } from "../lib/labels";
import { Amount, type Column, DataTable } from "./figures";

export type TransactionRow = Awaited<
  ReturnType<typeof listTransactions>
>["rows"][number];

/** Ids of the records a list names (for financeLabels). */
export const labelIds = (rows: readonly TransactionRow[]) => ({
  projects: rows.map((r) => r.projectId),
  tasks: rows.map((r) => r.taskId),
  items: rows.flatMap((r) => [r.marketplaceId, r.paymentMethodId]),
});

export function TransactionsTable({
  rows,
  labels,
  showProject = true,
  empty,
}: {
  rows: readonly TransactionRow[];
  labels: FinanceLabels;
  showProject?: boolean;
  empty: string;
}) {
  const columns: Column<TransactionRow>[] = [
    {
      header: "Date",
      cell: (r) => (
        <Link
          href={`/finance/payments/${r.id}`}
          className="font-medium whitespace-nowrap hover:underline"
        >
          {formatDate(r.occurredOn)}
        </Link>
      ),
    },
    {
      header: "Type",
      cell: (r) => (
        <span className="flex gap-1">
          <Badge variant="secondary">{KIND_LABELS[r.kind!]}</Badge>
          {r.voided && <Badge variant="outline">Voided</Badge>}
        </span>
      ),
    },
    ...(showProject
      ? [
          {
            header: "Project",
            cell: (r: TransactionRow) => labels.projects[r.projectId!] ?? "—",
          },
        ]
      : []),
    {
      header: "Amount",
      right: true,
      cell: (r) => <Amount value={r.amount} currency={r.currencyCode} />,
    },
    {
      header: "Contract amount",
      right: true,
      cell: (r) => (
        <Amount value={r.settledAmount} currency={r.contractCurrency} />
      ),
    },
    {
      header: "USD",
      right: true,
      cell: (r) =>
        r.kind === "exemption" ? (
          <span className="text-muted-foreground">No cash</span>
        ) : (
          <Amount value={r.amountUsd} />
        ),
    },
    {
      header: "Fees (USD)",
      right: true,
      cell: (r) =>
        r.kind === "exemption" ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <span className="block">
            <Amount value={r.marketplaceFeeUsd} />
            <span className="sr-only"> marketplace, </span>
            <span aria-hidden> + </span>
            <Amount value={r.processingFeeUsd} />
            <span className="sr-only"> processing</span>
          </span>
        ),
    },
    {
      header: "Marketplace and method",
      cell: (r) =>
        [r.marketplaceId, r.paymentMethodId]
          .flatMap((id) => (id && labels.items[id]) || [])
          .join(" · ") || "—",
    },
  ];
  return (
    <DataTable
      label="Payments, refunds and exemptions"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id!}
      empty={empty}
    />
  );
}
