import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import {
  RecalculateButton,
  SyncRangeForm,
} from "@/features/finance/components/admin-forms";
import { Section } from "@/features/finance/components/figures";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { companyToday } from "@/lib/company-time";

export const metadata: Metadata = { title: "Developer costs" };

export default async function CostsPage() {
  const { sections } = await requireFinanceSection("costs");
  const today = companyToday();
  return (
    <div className="space-y-6">
      <PageHeader
        title="Developer costs"
        description="Recorded time × the salary period in force on the work date."
      />
      <FinanceNav current="costs" sections={sections} />
      <Section
        id="sync"
        title="Synchronise"
        description="Adds the cost of time that has none yet, or that changed since. Nothing runs by itself: until you do this, reports show the cost as missing or out of date. Costs already recorded do not change, and archived projects are left as they are."
      >
        <SyncRangeForm from={`${today.slice(0, 7)}-01`} to={today} />
      </Section>
      <Section
        id="recalculate"
        title="Recalculate"
        description="After correcting a salary: replaces recorded costs with the current salary periods. A reason is required."
        actions={<RecalculateButton byEmployee={sections.salaries} />}
      >
        <ul className="list-inside list-disc text-sm text-muted-foreground">
          <li>
            <strong>Missing</strong>: time without a cost. Synchronise.
          </li>
          <li>
            <strong>Out of date</strong>: the time entry changed. Synchronise.
          </li>
          <li>
            <strong>Unknown</strong>: no salary period on the work date. Add the
            period, then recalculate.
          </li>
        </ul>
      </Section>
      {sections.reports && (
        <p className="text-sm">
          <Link
            href="/finance/reports?report=projects"
            className="underline"
          >
            See the cost status of each project
          </Link>
        </p>
      )}
    </div>
  );
}
