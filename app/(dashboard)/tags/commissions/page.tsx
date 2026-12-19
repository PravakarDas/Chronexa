import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  type Column,
  DataTable,
  Pager,
  Problem,
} from "@/features/finance/components/figures";
import { Filters } from "@/features/finance/components/filters";
import { href } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  attempt,
  readParams,
} from "@/features/finance/lib/params";
import { formatDate } from "@/features/projects/lib/format";
import { OwnTotals } from "@/features/tags/components/tag-widgets";
import { TagsNav } from "@/features/tags/components/tags-nav";
import { entryLabel } from "@/features/tags/lib/labels";
import { requireTagSection } from "@/features/tags/lib/section";
import { companyToday } from "@/lib/company-time";
import { myCommissions } from "@/server/modules/tags/report-service";

export const metadata: Metadata = { title: "My commissions" };

type OwnRow = Awaited<ReturnType<typeof myCommissions>>["rows"][number];

// A row of a project the employee can no longer see shows only its date,
// type and own amount; the service sends nothing else to show.
const COLUMNS: Column<{ key: string; r: OwnRow }>[] = [
  { header: "Date", cell: ({ r }) => formatDate(r.entryDate) },
  { header: "Type", cell: ({ r }) => entryLabel(r.cause, r.kind) },
  {
    header: "Project",
    cell: ({ r }) =>
      r.project ? (
        <Link href={`/projects/${r.project.id}`} className="hover:underline">
          {r.project.code} · {r.project.name}
        </Link>
      ) : (
        <span className="text-muted-foreground">Restricted project</span>
      ),
  },
  { header: "Application", cell: ({ r }) => r.applicationLabel ?? "—" },
  {
    header: "My amount",
    right: true,
    cell: ({ r }) => <Amount value={r.ownAmount} />,
  },
];

export default async function MyCommissionsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireTagSection("commissions");
  const today = companyToday();
  const from = q.date("from") ?? `${today.slice(0, 4)}-01-01`;
  const to = q.date("to") ?? today;
  const page = q.page();
  const own = await attempt(() => myCommissions(actor, { from, to, page }));
  const link = (p: number) =>
    href("/tags/commissions", { from, to, page: p });

  return (
    <div className="space-y-4">
      <PageHeader
        title="My commissions"
        description="Your own share of tag commissions."
      />
      <TagsNav current="commissions" sections={sections} />
      <Filters
        filters={[
          { type: "date", name: "from", label: "From", value: from },
          { type: "date", name: "to", label: "To", value: to },
        ]}
      />
      {own.ok ? (
        <>
          <OwnTotals totals={own.data.totals} />
          <p className="max-w-3xl text-sm text-muted-foreground">
            Totals of the whole period. A correction or an undone tagging is
            dated on the original commission, so an earlier month can change. A
            disassociation has its own date. These are records, not payments.
          </p>
          <DataTable
            label="My commissions"
            columns={COLUMNS}
            rows={own.data.rows.map((r, i) => ({ key: String(i), r }))}
            rowKey={({ key }) => key}
            empty="No commissions in this period."
          />
          <Pager
            previous={page > 1 ? link(page - 1) : null}
            next={
              page * own.data.pageSize < own.data.total ? link(page + 1) : null
            }
          />
        </>
      ) : (
        <Problem message={own.message} />
      )}
    </div>
  );
}
