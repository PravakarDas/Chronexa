import Link from "next/link";
import { cn } from "@/lib/utils";
import type { TagSections } from "@/server/modules/tags/options-service";

const ITEMS = [
  { key: "tags", href: "/tags", label: "Tags" },
  { key: "commissions", href: "/tags/commissions", label: "My commissions" },
  { key: "reports", href: "/tags/reports", label: "Reports" },
  { key: "rules", href: "/tags/rules", label: "Commission rates" },
] as const;

/** Sections the viewer can open; each page checks access itself. */
export function TagsNav({
  current,
  sections,
}: {
  current: (typeof ITEMS)[number]["key"];
  sections: TagSections;
}) {
  return (
    <nav aria-label="Tags" className="flex flex-wrap gap-1 border-b">
      {ITEMS.filter((i) => sections[i.key]).map((i) => (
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
