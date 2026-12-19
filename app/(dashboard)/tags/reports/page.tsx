import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  type Column,
  DataTable,
  Notice,
  Pager,
  Problem,
} from "@/features/finance/components/figures";
import type { Filter } from "@/features/finance/components/filters";
import { href, monthLabel } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  attempt,
  readParams,
} from "@/features/finance/lib/params";
import { TagFilters } from "@/features/tags/components/tag-filters";
import { TagsNav } from "@/features/tags/components/tags-nav";
import { requireTagSection } from "@/features/tags/lib/section";
import { companyToday } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { TAG_STATUS_LABELS } from "@/server/modules/tags/constants";
import {
  tagApplications,
  tagFilterLabels,
} from "@/server/modules/tags/options-service";
import { commissionReport, tagReport } from "@/server/modules/tags/report-service";
import { type TagStatus, tagStatus } from "@/server/modules/tags/schema";
import {
  COMMISSION_REPORT_GROUPS,
  TAG_REPORT_GROUPS,
} from "@/server/modules/tags/validation";

export const metadata: Metadata = { title: "Tag reports" };

type Group = (typeof TAG_REPORT_GROUPS)[number];
type Named = { key?: string | null; label?: string | null };
type TagCounts = Named &
  NonNullable<Awaited<ReturnType<typeof tagReport>>["totals"]>;
type Amounts = Named &
  NonNullable<Awaited<ReturnType<typeof commissionReport>>["totals"]>;

const GROUP_LABELS: Record<Group, string> = {
  status: "Status",
  application: "Zoho application",
  client: "Client",
  project: "Project",
  developer: "Developer",
  month: "Month",
};

const COUNTS: Column<TagCounts>[] = (
  [
    ["Tags", "total"],
    ["Pending", "pending"],
    ["Tagged", "tagged"],
    ["Tagged before", "taggedBefore"],
    ["Rejected", "rejected"],
    ["Disassociated", "disassociated"],
  ] as const
).map(([header, key]) => ({ header, right: true, cell: (r: TagCounts) => r[key] }));

const AMOUNTS: Column<Amounts>[] = (
  [
    ["Gross commissions", "grossAmount"],
    ["Corrections", "correctionAmount"],
    ["Disassociations", "disassociationAmount"],
    ["Net commissions", "netAmount"],
  ] as const
).map(([header, key]) => ({
  header,
  right: true,
  cell: (r: Amounts) => <Amount value={r[key]} />,
}));

/** The group a row stands for; the services send only visible ones. */
const groupColumn = (by: Group): Column<Named> => ({
  header: GROUP_LABELS[by],
  cell: (r) =>
    r.label == null ? (
      "No developer"
    ) : by === "status" ? (
      TAG_STATUS_LABELS[r.label as TagStatus]
    ) : by === "month" ? (
      monthLabel(r.label)
    ) : by === "project" ? (
      <Link
        href={`/projects/${r.key}?tab=tags`}
        className="font-medium hover:underline"
      >
        {r.label}
      </Link>
    ) : (
      r.label
    ),
});

export default async function TagReportsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireTagSection("reports");
  const clientsOn = can(actor, "clients.view");
  const developersOn = canField(actor, "tags", "developers", "read");
  const amountsOn = canField(actor, "tags", "commissions", "read");
  // A report or group the viewer cannot open falls back to the first one.
  const report =
    amountsOn && q.text("report") === "commissions" ? "commissions" : "tags";
  const allowed = (g: Group) =>
    (g !== "client" || clientsOn) && (g !== "developer" || developersOn);

  const today = companyToday();
  const from = q.date("from") ?? `${today.slice(0, 4)}-01-01`;
  const to = q.date("to") ?? today;
  const page = q.page();
  const application = q.id("application");
  const status = q.oneOf("status", tagStatus.enumValues);
  // A record the viewer cannot see has no name here and is not applied.
  const [{ project, client, developer }, applications] = await Promise.all([
    tagFilterLabels(actor, {
      projectId: q.id("project"),
      clientId: clientsOn ? q.id("client") : undefined,
      developerUserId: q.id("developer"),
    }),
    tagApplications(actor, { includeInactive: true }),
  ]);
  const input = {
    from,
    to,
    projectId: project?.id,
    clientId: client?.id,
    zohoApplicationId: application,
    developerUserId: developer?.id,
    page,
  };

  const groups: Group[] =
    report === "tags"
      ? TAG_REPORT_GROUPS.filter(allowed)
      : COMMISSION_REPORT_GROUPS.filter(allowed);
  const by: Group = groups.find((g) => g === q.text("by")) ?? groups[0];
  const link = (p: number) =>
    href("/tags/reports", {
      report,
      by,
      from,
      to,
      project: project?.id,
      client: client?.id,
      application,
      developer: developer?.id,
      status: report === "tags" ? status : undefined,
      page: p,
    });

  const filters: Filter[] = [
    ...(amountsOn
      ? ([
          {
            type: "choice",
            name: "report",
            label: "Report",
            value: report,
            options: [
              { value: "tags", label: "Tags" },
              { value: "commissions", label: "Commissions" },
            ],
          },
        ] satisfies Filter[])
      : []),
    {
      type: "choice",
      name: "by",
      label: "Group by",
      value: by,
      options: groups.map((g) => ({ value: g, label: GROUP_LABELS[g] })),
    },
    { type: "date", name: "from", label: "From", value: from },
    { type: "date", name: "to", label: "To", value: to },
    { type: "project", name: "project", label: "Project", value: project },
    ...(clientsOn
      ? ([
          { type: "client", name: "client", label: "Client", value: client },
        ] satisfies Filter[])
      : []),
    {
      type: "options",
      name: "application",
      label: "Zoho application",
      value: application ?? "",
      options: applications,
    },
    ...(developersOn
      ? ([
          {
            type: "developer",
            name: "developer",
            label: "Developer",
            value: developer,
          },
        ] satisfies Filter[])
      : []),
    ...(report === "tags"
      ? ([
          {
            type: "choice",
            name: "status",
            label: "Status",
            value: status ?? "",
            all: "Any status",
            options: tagStatus.enumValues.map((s) => ({
              value: s,
              label: TAG_STATUS_LABELS[s],
            })),
          },
        ] satisfies Filter[])
      : []),
  ];

  const pager = (hasMore: boolean) => (
    <Pager
      previous={page > 1 ? link(page - 1) : null}
      next={hasMore ? link(page + 1) : null}
    />
  );
  const partial = (complete: boolean) =>
    !complete && (
      <Notice>
        Only the tags you can see are included, so no total is shown. These are
        not company figures.
      </Notice>
    );
  const rowKey = (r: Named) => r.key ?? "none";

  let body: React.ReactNode;
  if (report === "tags") {
    const r = await attempt(() =>
      tagReport(actor, { ...input, groupBy: by, status }),
    );
    body = r.ok ? (
      <>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Tags requested in this period, by their current status. For how long
          tags have been waiting, see the{" "}
          <Link
            href="/tags?status=pending&sort=oldest"
            className="underline"
          >
            oldest pending tags
          </Link>
          .
        </p>
        {partial(r.data.complete)}
        {!r.data.additive && (
          <Notice>
            A tag with several developers counts once for each of them, so
            these rows overlap and add up to more than the total.
          </Notice>
        )}
        <DataTable<TagCounts>
          label="Tag report"
          columns={[groupColumn(by), ...COUNTS]}
          rows={r.data.rows}
          rowKey={rowKey}
          empty="No tags in this period."
          total={r.data.totals}
        />
        {pager(r.data.hasMore)}
      </>
    ) : (
      <Problem message={r.message} />
    );
  } else {
    const r = await attempt(() =>
      commissionReport(actor, { ...input, groupBy: by }),
    );
    body = r.ok ? (
      <>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Commissions by their own date. Corrections and undone taggings are
          dated on the original commission, so an earlier period can change
          later. A disassociation has its own date. Finance reports do not
          include these commissions.
          {developer && " Only this developer's shares are counted."}
        </p>
        {partial(r.data.complete)}
        <DataTable<Amounts>
          label="Commission report"
          columns={[groupColumn(by), ...AMOUNTS]}
          rows={r.data.rows}
          rowKey={rowKey}
          empty="No commissions in this period."
          total={r.data.totals}
        />
        {pager(r.data.hasMore)}
      </>
    ) : (
      <Problem message={r.message} />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Tag reports"
        description="Tags and commissions of the projects you can see."
      />
      <TagsNav current="reports" sections={sections} />
      <TagFilters filters={filters} />
      {body}
    </div>
  );
}
