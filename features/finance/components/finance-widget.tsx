import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { monthLabel } from "../lib/labels";
import { type CashFigures, CashGrid, Notice, ScopeNotice } from "./figures";

/** Dashboard: this month's cash and costs of the projects in scope. */
export function FinanceWidget({
  month,
  figures,
  companyWide,
}: {
  /** YYYY-MM */
  month: string;
  /** null = nothing recorded this month. */
  figures: CashFigures | null;
  companyWide: boolean;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>Finance in {monthLabel(month)}</CardTitle>
        <Button asChild size="sm" variant="outline">
          <Link href="/finance">Open finance</Link>
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <ScopeNotice companyWide={companyWide} />
        {figures ? (
          <CashGrid f={figures} profitLabel="Cash profit (estimate)" />
        ) : (
          <Notice>No payments, refunds or recorded time this month.</Notice>
        )}
      </CardContent>
    </Card>
  );
}
