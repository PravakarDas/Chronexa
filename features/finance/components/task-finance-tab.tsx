// The Finance tab of a task (server-rendered): its own price, its own
// payments and costs, and its subtree's price and cost. Each time entry and
// payment belongs to one task, so own figures never overlap.
import type { IncompleteReason } from "@/server/modules/finance/constants";
import type { getTaskPrice } from "@/server/modules/finance/pricing-service";
import {
  Amount,
  CostBadge,
  Figure,
  FigureGrid,
  Notice,
  Section,
} from "./figures";
import { TaskPriceButton } from "./pricing-forms";

/** One taskReport() row, as masked for the viewer. */
export interface TaskFigures {
  subtreePrice?: string | null;
  grossUsd?: string;
  refundsUsd?: string;
  netUsd?: string;
  marketplaceFeesUsd?: string;
  processingFeesUsd?: string;
  labourCostUsd?: string | null;
  costsComplete?: boolean;
  costReasons?: readonly IncompleteReason[];
  subtreeLabourCostUsd?: string | null;
  subtreeCostsComplete?: boolean;
  subtreeCostReasons?: readonly IncompleteReason[];
}

export function TaskFinanceTab({
  taskId,
  price,
  canEditPrice,
  readOnlyReason,
  report,
}: {
  taskId: string;
  /** null = the viewer cannot read prices. */
  price: Awaited<ReturnType<typeof getTaskPrice>> | null;
  canEditPrice: boolean;
  readOnlyReason: string | null;
  /** null = no reports access. */
  report: TaskFigures | null;
}) {
  return (
    <div className="space-y-8">
      {readOnlyReason && (
        <p
          role="status"
          className="rounded-md border border-dashed p-3 text-sm text-muted-foreground"
        >
          {readOnlyReason}
        </p>
      )}
      {price && (
        <Section
          id="task-price-title"
          title="Price"
          description="Agreed for this task. Counts only in projects with task-based pricing."
          actions={
            // Without pricing access the server decides whether a price applies.
            canEditPrice &&
            price.taskBased !== false && (
              <TaskPriceButton
                taskId={taskId}
                version={price.version}
                price={price.price}
                currency={price.contractCurrency}
              />
            )
          }
        >
          {price.taskBased === false && (
            <Notice>This project is not priced per task.</Notice>
          )}
          <FigureGrid>
            <Figure label="Own price">
              {price.price !== null && price.currencyCode ? (
                <Amount value={price.price} currency={price.currencyCode} />
              ) : (
                "Not set"
              )}
            </Figure>
            {report && price.contractCurrency && price.taskBased && (
              <Figure
                label="With subtasks"
                hint="The own price, or else the sum of the subtasks"
              >
                <Amount
                  value={report.subtreePrice}
                  currency={price.contractCurrency}
                />
              </Figure>
            )}
          </FigureGrid>
        </Section>
      )}
      {report && (
        <Section
          id="task-cash-title"
          title="Payments and costs"
          description="In USD. Payments count here only when they name this task."
          actions={
            report.costReasons && (
              <CostBadge
                complete={report.costsComplete}
                reasons={report.costReasons}
              />
            )
          }
        >
          <FigureGrid>
            <Figure label="Gross payments">
              <Amount value={report.grossUsd} />
            </Figure>
            <Figure label="Refunds">
              <Amount value={report.refundsUsd} />
            </Figure>
            <Figure label="Net receipts">
              <Amount value={report.netUsd} />
            </Figure>
            <Figure label="Marketplace fees">
              <Amount value={report.marketplaceFeesUsd} />
            </Figure>
            <Figure label="Processing fees">
              <Amount value={report.processingFeesUsd} />
            </Figure>
            <Figure label="Own developer costs">
              <Amount
                value={report.labourCostUsd}
                reasons={report.costReasons}
              />
            </Figure>
            <Figure label="Developer costs with subtasks">
              <Amount
                value={report.subtreeLabourCostUsd}
                reasons={report.subtreeCostReasons}
              />
            </Figure>
          </FigureGrid>
        </Section>
      )}
      {!price && !report && (
        <Notice>Your role does not include any figures of this task.</Notice>
      )}
    </div>
  );
}
