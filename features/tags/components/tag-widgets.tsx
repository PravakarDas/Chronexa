// Dashboard cards of Tags. Both show only what the viewer may see.
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Amount,
  Figure,
  FigureGrid,
} from "@/features/finance/components/figures";
import { monthLabel } from "@/features/finance/lib/labels";
import type {
  myCommissions,
  pendingTags,
} from "@/server/modules/tags/report-service";

type Totals = Awaited<ReturnType<typeof myCommissions>>["totals"];

function WidgetCard({
  title,
  href,
  link,
  children,
}: {
  title: string;
  href: string;
  link: string;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>{title}</CardTitle>
        <Button asChild size="sm" variant="outline">
          <Link href={href}>{link}</Link>
        </Button>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function PendingTagsWidget({
  data,
}: {
  data: Awaited<ReturnType<typeof pendingTags>>;
}) {
  return (
    <WidgetCard
      title="Pending tags"
      href="/tags?status=pending&sort=oldest"
      link="Open pending tags"
    >
      <FigureGrid>
        <Figure label="Waiting" hint="Among the tags you can see">
          {data.count}
        </Figure>
        {data.oldestDays !== null && (
          <Figure label="Longest wait">
            {data.oldestDays} {data.oldestDays === 1 ? "day" : "days"}
          </Figure>
        )}
      </FigureGrid>
    </WidgetCard>
  );
}

/** Gross, corrections, disassociations and net of the viewer's own shares. */
export function OwnTotals({ totals }: { totals: Totals }) {
  return (
    <FigureGrid>
      <Figure label="Earned">
        <Amount value={totals.grossAmount} />
      </Figure>
      <Figure label="Corrections">
        <Amount value={totals.correctionAmount} />
      </Figure>
      <Figure label="Disassociations">
        <Amount value={totals.disassociationAmount} />
      </Figure>
      <Figure label="Net">
        <Amount value={totals.netAmount} />
      </Figure>
    </FigureGrid>
  );
}

export function OwnCommissionsWidget({
  month,
  totals,
}: {
  /** YYYY-MM */
  month: string;
  totals: Totals;
}) {
  return (
    <WidgetCard
      title={`My commissions in ${monthLabel(month)}`}
      href="/tags/commissions"
      link="Open my commissions"
    >
      <OwnTotals totals={totals} />
    </WidgetCard>
  );
}
