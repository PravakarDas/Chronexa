import Link from "next/link";
import { cn } from "@/lib/utils";

const ITEMS = [
  { key: "week", href: "/timesheets", label: "My time" },
  { key: "all", href: "/timesheets?view=all", label: "All entries" },
  { key: "reports", href: "/timesheets/reports", label: "Reports" },
] as const;

/** Sections of the Timesheets area (every one needs timesheets.view). */
export function TimesheetsNav({ current }: { current: (typeof ITEMS)[number]["key"] }) {
  return (
    <nav aria-label="Timesheets" className="flex flex-wrap gap-1 border-b">
      {ITEMS.map((i) => (
        <Link
          key={i.key}
          href={i.href}
          aria-current={current === i.key ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 px-3 py-2 text-sm hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            current === i.key ? "border-foreground font-medium" : "border-transparent text-muted-foreground",
          )}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
