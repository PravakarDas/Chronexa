import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import { CountriesTable } from "@/features/reference-data/components/countries-table";
import { ReferenceItemsTable } from "@/features/reference-data/components/reference-items-table";
import { cn } from "@/lib/utils";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import {
  REFERENCE_CATEGORIES,
  REFERENCE_CATEGORY_KEYS,
  type ReferenceCategory,
  isReferenceCategory,
} from "@/server/modules/reference-data/categories";
import { listCountries, listReferenceItems } from "@/server/modules/reference-data/service";
import { COUNTRY_LIST_STATUSES } from "@/server/modules/reference-data/validation";

export const metadata: Metadata = { title: "Reference data" };

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

export default async function ReferenceDataPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor } = await requirePagePermission("settings.view");
  const canManage = can(actor, "settings.manage");
  const tabParam = first(sp.tab);
  const tab: "countries" | ReferenceCategory = isReferenceCategory(tabParam) ? tabParam : "countries";

  const tabs: { key: string; label: string }[] = [
    { key: "countries", label: "Countries" },
    ...REFERENCE_CATEGORY_KEYS.map((k) => ({ key: k, label: REFERENCE_CATEGORIES[k].label })),
  ];

  let body: React.ReactNode;
  if (tab === "countries") {
    const statusParam = first(sp.status);
    const data = await listCountries(actor, {
      search: first(sp.q)?.slice(0, 100) || undefined,
      status: (COUNTRY_LIST_STATUSES as readonly string[]).includes(statusParam ?? "")
        ? (statusParam as (typeof COUNTRY_LIST_STATUSES)[number])
        : undefined,
      page: Math.min(1000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1)),
    });
    body = (
      <CountriesTable rows={data.rows} total={data.total} page={data.page} pageSize={data.pageSize} canManage={canManage} />
    );
  } else {
    const items = await listReferenceItems(actor, { category: tab, includeArchived: true });
    const def = REFERENCE_CATEGORIES[tab];
    body = (
      <ReferenceItemsTable
        category={tab}
        singular={def.singular}
        description={def.description}
        canManage={canManage}
        items={items.map((i) => ({
          id: i.id,
          label: i.label,
          description: i.description,
          sortOrder: i.sortOrder,
          isActive: i.isActive,
          archived: i.archivedAt !== null,
          version: i.version,
        }))}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Reference data"
        description="Lists used by forms across Chronexa. Changes apply to new selections; existing records keep their values."
      />
      <nav aria-label="Reference data lists" className="flex flex-wrap gap-1">
        {tabs.map((t) => (
          <Link
            key={t.key}
            href={`/admin/reference-data?tab=${t.key}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              tab === t.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {body}
    </div>
  );
}
