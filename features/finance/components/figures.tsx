// Display of financial figures (Server and Client Components). Three cases
// are never mixed up, and none of them is ever shown as zero:
//   property absent  the server removed it: "Restricted";
//   null             no complete value: "Not available", with the reasons;
//   a string         the exact value.
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatAmount } from "@/lib/currency";
import {
  type IncompleteReason,
  SETTLEMENT_LABELS,
  type SettlementStatus,
} from "@/server/modules/finance/constants";
import { costState, exact, reasonText } from "../lib/labels";

type Value = string | null | undefined;
type Reasons = readonly IncompleteReason[];

export function Amount({
  value,
  currency = "USD",
  reasons = [],
}: {
  value: Value;
  currency?: string;
  reasons?: Reasons;
}) {
  if (value === undefined) {
    return <span className="text-muted-foreground">Restricted</span>;
  }
  if (value === null) {
    return (
      <span className="text-muted-foreground">
        Not available
        {reasons.length > 0 && (
          <span className="block text-xs font-normal whitespace-normal">
            {reasonText(reasons)}
          </span>
        )}
      </span>
    );
  }
  return (
    <span className="tabular-nums">
      {formatAmount(value, currency)}
    </span>
  );
}

export function Percent({ value }: { value: Value }) {
  return typeof value === "string" ? (
    <span className="tabular-nums">{exact(value)} %</span>
  ) : (
    <Amount value={value} />
  );
}

export function Figure({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-md border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-semibold">
        {children}
        {hint && (
          <span className="block text-xs font-normal text-muted-foreground">
            {hint}
          </span>
        )}
      </dd>
    </div>
  );
}

export function FigureGrid({ children }: { children: React.ReactNode }) {
  return (
    <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">{children}</dl>
  );
}

/** Cash, costs and profit of a period or a project, as the services mask them. */
export interface CashFigures {
  grossUsd?: string;
  refundsUsd?: string;
  netUsd?: string;
  marketplaceFeesUsd?: string;
  processingFeesUsd?: string;
  netAfterFeesUsd?: string | null;
  labourCostUsd?: string | null;
  costsComplete?: boolean;
  costReasons?: Reasons;
  cashProfitUsd?: string | null;
  cashMarginPercent?: string | null;
  profitReasons?: Reasons;
}

export function CashGrid({
  f,
  profitLabel = "Cash profit",
}: {
  f: CashFigures;
  profitLabel?: string;
}) {
  return (
    <FigureGrid>
      <Figure label="Gross payments">
        <Amount value={f.grossUsd} />
      </Figure>
      <Figure label="Refunds">
        <Amount value={f.refundsUsd} />
      </Figure>
      <Figure label="Net receipts" hint="Payments less refunds">
        <Amount value={f.netUsd} />
      </Figure>
      <Figure label="Marketplace fees">
        <Amount value={f.marketplaceFeesUsd} />
      </Figure>
      <Figure label="Processing fees">
        <Amount value={f.processingFeesUsd} />
      </Figure>
      <Figure label="Net cash after fees">
        <Amount value={f.netAfterFeesUsd} />
      </Figure>
      {/* Costs and profit are sent only with reports access. */}
      {f.costReasons && (
        <>
          <Figure label="Developer costs">
            <Amount value={f.labourCostUsd} reasons={f.costReasons} />
          </Figure>
          <Figure label={profitLabel} hint="Net cash after fees less costs">
            <Amount value={f.cashProfitUsd} reasons={f.profitReasons} />
          </Figure>
          <Figure label="Cash margin" hint="Of net receipts">
            <Percent value={f.cashMarginPercent} />
          </Figure>
        </>
      )}
    </FigureGrid>
  );
}

const COST_STATES = {
  current: { label: "Costs current", variant: "secondary" },
  missing: { label: "Costs missing", variant: "outline" },
  stale: { label: "Costs out of date", variant: "outline" },
  unknown: { label: "Costs unknown", variant: "outline" },
  unavailable: { label: "Costs not available", variant: "outline" },
} as const;

export function CostBadge({
  complete = false,
  reasons = [],
}: {
  complete?: boolean;
  reasons?: Reasons;
}) {
  const s = COST_STATES[costState(complete, reasons)];
  return <Badge variant={s.variant}>{s.label}</Badge>;
}

export function SettlementBadge({
  status,
}: {
  status: SettlementStatus | null | undefined;
}) {
  if (!status) return <span className="text-muted-foreground">Restricted</span>;
  return (
    <Badge
      variant={
        status === "paid" || status === "exempted" ? "secondary" : "outline"
      }
    >
      {SETTLEMENT_LABELS[status]}
    </Badge>
  );
}

export function Notice({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="note"
      className="rounded-md border border-dashed p-3 text-sm text-muted-foreground"
    >
      {children}
    </p>
  );
}

export function ScopeNotice({ companyWide }: { companyWide: boolean }) {
  return companyWide ? null : (
    <Notice>
      Only the projects you can see are included. These are not company totals.
    </Notice>
  );
}

export function Problem({ message }: { message: string }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}

export function Section({
  id,
  title,
  description,
  actions,
  children,
}: {
  id: string;
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id={id} className="text-lg font-semibold">
            {title}
          </h2>
          {description && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export interface Column<T> {
  header: string;
  cell: (row: T) => React.ReactNode;
  right?: boolean;
}

/** A report table; `total` is a row of the same shape shown last. */
export function DataTable<T>({
  label,
  columns,
  rows,
  rowKey,
  empty,
  total,
}: {
  label: string;
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  empty: string;
  total?: T | null;
}) {
  const align = (c: Column<T>) => (c.right ? "text-right" : undefined);
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table aria-label={label}>
        <TableHeader>
          <TableRow>
            {columns.map((c) => (
              <TableHead key={c.header} className={align(c)}>
                {c.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && (
            <TableRow>
              <TableCell
                colSpan={columns.length}
                className="h-24 text-center text-muted-foreground"
              >
                {empty}
              </TableCell>
            </TableRow>
          )}
          {rows.map((r) => (
            <TableRow key={rowKey(r)}>
              {columns.map((c) => (
                <TableCell key={c.header} className={align(c)}>
                  {c.cell(r)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
        {total && rows.length > 0 && (
          <TableFooter>
            <TableRow>
              {columns.map((c, i) => (
                <TableCell key={c.header} className={align(c)}>
                  {i === 0 ? "Total" : c.cell(total)}
                </TableCell>
              ))}
            </TableRow>
          </TableFooter>
        )}
      </Table>
    </div>
  );
}

/** Previous / next links; `null` leaves a side out. */
export function Pager({
  previous,
  next,
}: {
  previous: string | null;
  next: string | null;
}) {
  if (!previous && !next) return null;
  return (
    <nav aria-label="Pages" className="flex justify-end gap-2">
      {previous && (
        <Button asChild size="sm" variant="outline">
          <Link href={previous}>Previous</Link>
        </Button>
      )}
      {next && (
        <Button asChild size="sm" variant="outline">
          <Link href={next}>Next</Link>
        </Button>
      )}
    </nav>
  );
}

/** Columns for cash, fees, costs and profit (every grouped cash report). */
export const CASH_COLUMNS: readonly Column<CashFigures>[] = [
  {
    header: "Gross payments",
    right: true,
    cell: (r) => <Amount value={r.grossUsd} />,
  },
  {
    header: "Refunds",
    right: true,
    cell: (r) => <Amount value={r.refundsUsd} />,
  },
  {
    header: "Net receipts",
    right: true,
    cell: (r) => <Amount value={r.netUsd} />,
  },
  {
    header: "Marketplace fees",
    right: true,
    cell: (r) => <Amount value={r.marketplaceFeesUsd} />,
  },
  {
    header: "Processing fees",
    right: true,
    cell: (r) => <Amount value={r.processingFeesUsd} />,
  },
  {
    header: "Net after fees",
    right: true,
    cell: (r) => <Amount value={r.netAfterFeesUsd} />,
  },
  {
    header: "Developer costs",
    right: true,
    cell: (r) => <Amount value={r.labourCostUsd} reasons={r.costReasons} />,
  },
  {
    header: "Cash profit (estimate)",
    right: true,
    cell: (r) => <Amount value={r.cashProfitUsd} reasons={r.profitReasons} />,
  },
  {
    header: "Margin",
    right: true,
    cell: (r) => <Percent value={r.cashMarginPercent} />,
  },
];
