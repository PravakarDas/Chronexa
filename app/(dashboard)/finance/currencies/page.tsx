import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { CurrencyManager } from "@/features/finance/components/admin-forms";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { listCurrencies } from "@/server/modules/finance/pricing-service";

export const metadata: Metadata = { title: "Currencies" };

export default async function CurrenciesPage() {
  const { actor, sections } = await requireFinanceSection("currencies");
  return (
    <div className="space-y-4">
      <PageHeader
        title="Currencies"
        description="Currencies offered for new payments, pricing, fees and salaries. Existing records keep theirs."
      />
      <FinanceNav current="currencies" sections={sections} />
      <CurrencyManager currencies={await listCurrencies(actor)} />
    </div>
  );
}
