import Link from "next/link";
import { cn } from "@/lib/utils";
import type { FinanceSections } from "@/server/modules/finance/options-service";

const ITEMS = [
  { key: "overview", href: "/finance", label: "Overview" },
  { key: "payments", href: "/finance/payments", label: "Payments" },
  { key: "reports", href: "/finance/reports", label: "Reports" },
  { key: "fees", href: "/finance/fees", label: "Fee rules" },
  { key: "salaries", href: "/finance/salaries", label: "Salaries" },
  { key: "costs", href: "/finance/costs", label: "Costs" },
  { key: "currencies", href: "/finance/currencies", label: "Currencies" },
] as const;

/** Sections the viewer can open; each page checks access itself. */
export function FinanceNav({
  current,
  sections,
}: {
  current: (typeof ITEMS)[number]["key"];
  sections: FinanceSections;
}) {
  return (
    <nav aria-label="Finance" className="flex flex-wrap gap-1 border-b">
      {ITEMS.filter((i) => i.key === "overview" || sections[i.key]).map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={current === i.key ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 px-3 py-2 text-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            current === i.key
              ? "border-foreground font-medium"
              : "border-transparent text-muted-foreground",
          )}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
