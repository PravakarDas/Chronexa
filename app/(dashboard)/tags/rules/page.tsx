import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/features/access/components/page-header";
import {
  type Column,
  DataTable,
  Notice,
  Pager,
} from "@/features/finance/components/figures";
import { href } from "@/features/finance/lib/labels";
import { type SearchParams, readParams } from "@/features/finance/lib/params";
import { formatDate } from "@/features/projects/lib/format";
import {
  AddRateButtons,
  CorrectRateButton,
} from "@/features/tags/components/rate-forms";
import { TagsNav } from "@/features/tags/components/tags-nav";
import { restricted } from "@/features/tags/components/tags-table";
import { rateText } from "@/features/tags/lib/labels";
import { requireTagSection } from "@/features/tags/lib/section";
import { companyToday } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { tagApplications } from "@/server/modules/tags/options-service";
import { listRates } from "@/server/modules/tags/rule-service";

export const metadata: Metadata = { title: "Commission rates" };

type Rate = Awaited<ReturnType<typeof listRates>>["rows"][number];

export default async function RatesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireTagSection("rules");
  const voided = q.text("voided") === "1";
  const page = q.page();
  const canManage =
    can(actor, "tags.manage_rules") &&
    canField(actor, "tags", "commissions", "edit");
  const [rates, applications] = await Promise.all([
    listRates(actor, { includeVoided: voided, page }),
    canManage ? tagApplications(actor, { includeInactive: true }) : [],
  ]);
  const today = companyToday();
  const link = (p: number) =>
    href("/tags/rules", { voided: voided ? "1" : undefined, page: p });

  /** Dates are ISO strings: they compare as text. */
  const state = (r: Rate) =>
    r.voided
      ? "Voided"
      : r.effectiveFrom! > today
        ? "Upcoming"
        : r.nextFrom && r.nextFrom <= today
          ? "Replaced"
          : "In force";
  // Global rows come first. A retired default (null) is no rate.
  const hasDefault = rates.rows.some(
    (r) =>
      r.zohoApplicationId === null &&
      r.rateAmount !== null &&
      state(r) === "In force",
  );
  const columns: Column<Rate>[] = [
    {
      header: "Applies to",
      cell: (r) =>
        r.zohoApplicationId === null ? "Global default" : r.applicationLabel,
    },
    {
      header: "Commission per tag",
      cell: (r) => rateText(r.rateAmount ?? null, r.zohoApplicationId === null),
    },
    { header: "From", cell: (r) => formatDate(r.effectiveFrom) },
    {
      header: "Replaced from",
      cell: (r) => (r.nextFrom ? formatDate(r.nextFrom) : "—"),
    },
    {
      header: "Status",
      cell: (r) => (
        <Badge variant={state(r) === "In force" ? "secondary" : "outline"}>
          {state(r)}
        </Badge>
      ),
    },
    ...(voided
      ? [
          {
            header: "Reason",
            cell: (r: Rate) =>
              r.voidReason === undefined ? restricted : (r.voidReason ?? "—"),
          },
        ]
      : []),
    ...(canManage
      ? [
          {
            header: "Actions",
            right: true,
            cell: (r: Rate) =>
              !r.voided && (
                <CorrectRateButton
                  rate={{
                    id: r.id!,
                    version: r.version!,
                    amount: r.rateAmount ?? null,
                    effectiveFrom: r.effectiveFrom!,
                  }}
                />
              ),
          },
        ]
      : []),
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Commission rates"
        description="What one tagged customer earns, in USD."
      >
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <AddRateButtons applications={applications} today={today} />
          </div>
        )}
      </PageHeader>
      <TagsNav current="rules" sections={sections} />
      <div className="max-w-3xl space-y-1 text-sm text-muted-foreground">
        <p>
          The rate of the application in force on the tagged date is used, else
          the global default. Without either, a tag cannot be marked as tagged.
          A rate of 0 is a rate: the tag is tagged and earns nothing.
        </p>
        <p>
          Changing a rate never changes a recorded commission. To apply a
          corrected rate to an earlier tag, correct the commission on that tag.
        </p>
      </div>
      {page === 1 && !hasDefault && (
        <Notice>
          No global default is in force today. Applications without a rate of
          their own cannot be tagged.
        </Notice>
      )}
      <p className="text-sm">
        <Link
          href={voided ? "/tags/rules" : "/tags/rules?voided=1"}
          className="underline"
        >
          {voided ? "Hide voided rates" : "Show voided rates"}
        </Link>
      </p>
      <DataTable
        label="Commission rates"
        columns={columns}
        rows={rates.rows}
        rowKey={(r) => r.id!}
        empty="No commission rates yet."
      />
      <Pager
        previous={page > 1 ? link(page - 1) : null}
        next={rates.hasMore ? link(page + 1) : null}
      />
    </div>
  );
}
