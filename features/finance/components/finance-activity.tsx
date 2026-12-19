import {
  type ActivityRow,
  ActivityTable,
} from "@/features/shared/components/activity-table";

// Labels of the audit payload properties written by Finance. Values the
// reader may not see are removed by the server; reason and note text is
// never in the log.
const FIELD_LABELS: Record<string, string> = {
  kind: "Type",
  occurredOn: "Date",
  currencyCode: "Currency",
  amount: "Amount",
  usdRate: "USD rate",
  contractCurrency: "Contract currency",
  settledAmount: "Contract amount",
  marketplaceFee: "Marketplace fee",
  processingFee: "Processing fee",
  marketplaceFeeCalculated: "Marketplace fee by rule",
  processingFeeCalculated: "Processing fee by rule",
  transactionReference: "Reference",
  notesGiven: "Notes recorded",
  reasonGiven: "Reason recorded",
  voided: "Voided",
  billingStartMonth: "First billed month",
  billingEndMonth: "Last billed month",
  contractUsdRate: "Contract USD rate",
  rateKind: "Rate type",
  effectiveFrom: "From",
  rateAmount: "Rate",
  price: "Price",
  basis: "Calculated on",
  percent: "Percentage",
  fixedAmount: "Fixed amount",
  fixedCurrency: "Fixed amount currency",
  active: "Active",
};

// Identifiers are noise for readers.
const HIDDEN = new Set([
  "projectId",
  "clientId",
  "taskId",
  "marketplaceId",
  "paymentMethodId",
  "marketplaceFeeRuleId",
  "processingFeeRuleId",
  "refundOfId",
  "replacedById",
  "replacesId",
]);

export function FinanceActivity({
  activity,
  basePath,
}: {
  activity: {
    rows: ActivityRow[];
    page: number;
    total: number;
    pageSize: number;
  };
  basePath: string;
}) {
  return (
    <ActivityTable
      {...activity}
      basePath={basePath}
      tab="finance"
      pageKey="fpage"
      description="Who recorded or changed what. Times are UTC."
      fieldLabels={FIELD_LABELS}
      hiddenKeys={HIDDEN}
    />
  );
}
