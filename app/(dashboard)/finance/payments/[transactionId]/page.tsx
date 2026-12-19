import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { formatUtc } from "@/features/access/lib/labels";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  Notice,
  Section,
} from "@/features/finance/components/figures";
import { FinanceActivity } from "@/features/finance/components/finance-activity";
import {
  type LedgerRecord,
  TransactionActions,
} from "@/features/finance/components/ledger-forms";
import {
  TransactionsTable,
  labelIds,
} from "@/features/finance/components/transactions-table";
import { KIND_LABELS, exact } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  isUuid,
  nullIfMissing,
  readParams,
} from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { Row } from "@/features/projects/components/project-detail";
import { formatDate } from "@/features/projects/lib/format";
import { companyToday } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { listFinanceActivity } from "@/server/modules/finance/activity-service";
import { getTransaction } from "@/server/modules/finance/ledger-service";
import {
  financeLabels,
  projectFinanceAccess,
} from "@/server/modules/finance/options-service";

export const metadata: Metadata = { title: "Payment" };

const restricted = <span className="text-muted-foreground">Restricted</span>;

export default async function TransactionPage({
  params,
  searchParams,
}: {
  params: Promise<{ transactionId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { transactionId } = await params;
  const q = readParams(await searchParams);
  const { actor } = await requireFinanceSection("payments");
  if (!isUuid(transactionId)) notFound();
  // Missing and out of scope are the same.
  const found = await getTransaction(actor, { transactionId }).catch(
    nullIfMissing,
  );
  if (!found) notFound();
  const { transaction: t, refunds, replacesId } = found;
  const projectId = t.projectId!;
  const [access, labels, activity] = await Promise.all([
    projectFinanceAccess(actor, projectId),
    financeLabels(actor, labelIds([t, ...refunds])),
    can(actor, "finance.view_activity")
      ? listFinanceActivity(actor, {
          projectId,
          transactionId,
          page: q.page("fpage"),
        }).catch(nullIfMissing)
      : null,
  ]);
  const project = { id: projectId, label: labels.projects[projectId] ?? "" };
  const kind = t.kind!;
  const item = (id: string | null | undefined) =>
    (id && labels.items[id]) || null;
  const record: LedgerRecord = {
    id: t.id!,
    version: t.version!,
    kind,
    occurredOn: t.occurredOn!,
    currencyCode: t.currencyCode,
    amount: t.amount,
    usdRate: t.usdRate,
    contractCurrency: t.contractCurrency,
    settledAmount: t.settledAmount,
    marketplaceFee: t.marketplaceFee,
    processingFee: t.processingFee,
    transactionReference: t.transactionReference,
    notes: t.notes,
    reason: t.reason,
    marketplaceId: t.marketplaceId ?? null,
    paymentMethodId: t.paymentMethodId ?? null,
    marketplaceLabel: item(t.marketplaceId),
    paymentMethodLabel: item(t.paymentMethodId),
    task: t.taskId ? { id: t.taskId, label: labels.tasks[t.taskId] ?? "" } : null,
    taskRestricted: t.taskRestricted ?? false,
  };
  const active = !t.voided;
  const hasRefunds = refunds.some((r) => !r.voided);
  /**
   * An actual fee, next to what the rule gave when it was recorded; only its
   * USD value for a viewer who cannot see the payment's currency.
   */
  const fee = (
    actual: string | undefined,
    calculated: string | null | undefined,
    inUsd: string | null | undefined,
  ) =>
    actual === undefined || t.currencyCode === undefined ? (
      <Amount value={inUsd} />
    ) : (
      <>
        <Amount value={actual} currency={t.currencyCode} />
        {kind === "payment" && (
          <span className="text-muted-foreground">
            {calculated ? (
              <>
                {" "}
                (by rule: <Amount value={calculated} currency={t.currencyCode} />)
              </>
            ) : (
              " (no rule amount)"
            )}
          </span>
        )}
      </>
    );

  return (
    <div className="space-y-6">
      <Link
        href="/finance/payments"
        className="text-sm text-muted-foreground hover:underline"
      >
        ← Payments
      </Link>
      <PageHeader
        title={`${KIND_LABELS[kind]} of ${formatDate(t.occurredOn)}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Link
              href={`/projects/${projectId}?tab=finance`}
              className="hover:underline"
            >
              {project.label}
            </Link>
            <Badge variant={active ? "secondary" : "outline"}>
              {active ? "Active" : "Voided"}
            </Badge>
          </span>
        }
      >
        {active && (
          <TransactionActions
            record={record}
            project={project}
            today={companyToday()}
            canRefund={kind === "payment" && access.recordRefunds}
            canCorrect={access.correct[kind] && !hasRefunds}
            canVoid={access.voidRecords && !hasRefunds}
          />
        )}
      </PageHeader>
      {access.readOnlyReason && <Notice>{access.readOnlyReason}</Notice>}
      {active && hasRefunds && access.voidRecords && (
        <Notice>
          This payment has active refunds. Void them before correcting or
          voiding it.
        </Notice>
      )}
      {!active && (
        <Notice>
          Voided{t.voidedAt ? ` on ${formatUtc(t.voidedAt)}` : ""}: it counts in
          no figure.{" "}
          {t.voidReason ? `Reason: ${t.voidReason}. ` : ""}
          {t.replacedById && (
            <Link
              href={`/finance/payments/${t.replacedById}`}
              className="underline"
            >
              Open its replacement
            </Link>
          )}
        </Notice>
      )}
      {replacesId && (
        <Notice>
          This record corrects{" "}
          <Link href={`/finance/payments/${replacesId}`} className="underline">
            an earlier one
          </Link>
          .
        </Notice>
      )}

      <dl className="max-w-2xl divide-y">
        <Row
          label="Amount"
          value={<Amount value={t.amount} currency={t.currencyCode} />}
        />
        <Row
          label="Contract amount"
          value={
            <Amount value={t.settledAmount} currency={t.contractCurrency} />
          }
        />
        {kind !== "exemption" && (
          <>
            <Row
              label="Rate to USD"
              value={t.usdRate ? exact(t.usdRate) : restricted}
            />
            <Row label="In USD" value={<Amount value={t.amountUsd} />} />
            <Row
              label={
                kind === "refund" ? "Marketplace fee returned" : "Marketplace fee"
              }
              value={fee(
                t.marketplaceFee,
                t.marketplaceFeeCalculated,
                t.marketplaceFeeUsd,
              )}
            />
            <Row
              label={
                kind === "refund" ? "Processing fee returned" : "Processing fee"
              }
              value={fee(
                t.processingFee,
                t.processingFeeCalculated,
                t.processingFeeUsd,
              )}
            />
            <Row label="Marketplace" value={record.marketplaceLabel} />
            <Row label="Payment method" value={record.paymentMethodLabel} />
            <Row
              label="Task"
              value={
                record.task ? (
                  <Link
                    href={`/tasks/${record.task.id}`}
                    className="hover:underline"
                  >
                    {record.task.label}
                  </Link>
                ) : record.taskRestricted ? (
                  "A task you cannot see"
                ) : (
                  "Whole project"
                )
              }
            />
            <Row
              label="Reference"
              value={
                t.transactionReference === undefined
                  ? restricted
                  : t.transactionReference
              }
            />
          </>
        )}
        {kind === "exemption" && (
          <Row
            label="Reason"
            value={t.reason === undefined ? restricted : t.reason}
          />
        )}
        <Row
          label="Internal notes"
          value={t.notes === undefined ? restricted : t.notes}
        />
        {t.refundOfId && (
          <Row
            label="Refund of"
            value={
              <Link
                href={`/finance/payments/${t.refundOfId}`}
                className="underline"
              >
                Open the payment
              </Link>
            }
          />
        )}
        <Row
          label="Recorded"
          value={t.createdAt ? formatUtc(t.createdAt) : null}
        />
      </dl>

      {kind === "payment" && (
        <Section id="refunds" title="Refunds">
          <TransactionsTable
            rows={refunds}
            labels={labels}
            showProject={false}
            empty="No refunds."
          />
        </Section>
      )}
      {activity && (
        <Section id="history" title="History">
          <FinanceActivity
            activity={activity}
            basePath={`/finance/payments/${transactionId}`}
          />
        </Section>
      )}
    </div>
  );
}
