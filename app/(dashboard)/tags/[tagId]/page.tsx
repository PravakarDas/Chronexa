import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { formatUtc } from "@/features/access/lib/labels";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  type Column,
  DataTable,
  Notice,
  Section,
} from "@/features/finance/components/figures";
import {
  type SearchParams,
  isUuid,
  nullIfMissing,
  readParams,
} from "@/features/finance/lib/params";
import { Row } from "@/features/projects/components/project-detail";
import { formatDate } from "@/features/projects/lib/format";
import { TagActivity } from "@/features/tags/components/tag-activity";
import {
  CorrectCommissionButton,
  EditTagButton,
  StatusActions,
} from "@/features/tags/components/tag-forms";
import {
  Commission,
  TagStatusBadge,
  restricted,
} from "@/features/tags/components/tags-table";
import { entryLabel, inForceId } from "@/features/tags/lib/labels";
import { requireTagSection } from "@/features/tags/lib/section";
import { companyToday } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { listTagActivity } from "@/server/modules/tags/activity-service";
import { TAG_STATUS_LABELS } from "@/server/modules/tags/constants";
import {
  formContext,
  tagAccess,
  tagApplications,
} from "@/server/modules/tags/options-service";
import { getTag } from "@/server/modules/tags/tag-service";

export const metadata: Metadata = { title: "Tag" };

type Tag = Awaited<ReturnType<typeof getTag>>;
type Entry = NonNullable<Tag["commissions"]>[number];
type Change = Tag["history"][number];

const HISTORY: Column<Change>[] = [
  {
    header: "Status",
    cell: (h) => (
      <span className="font-medium">{TAG_STATUS_LABELS[h.toStatus!]}</span>
    ),
  },
  { header: "Date", cell: (h) => formatDate(h.effectiveOn) },
  {
    header: "Reason",
    cell: (h) => (h.reason === undefined ? restricted : (h.reason ?? "—")),
  },
  { header: "By", cell: (h) => h.changedByName ?? "—" },
  { header: "Recorded", cell: (h) => formatUtc(h.changedAt!) },
];

export default async function TagPage({
  params,
  searchParams,
}: {
  params: Promise<{ tagId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { tagId } = await params;
  const q = readParams(await searchParams);
  const { actor } = await requireTagSection("tags");
  if (!isUuid(tagId)) notFound();
  // Missing and out of scope are the same.
  const [t, access] = await Promise.all([
    getTag(actor, { tagId }).catch(nullIfMissing),
    tagAccess(actor, { tagId }).catch(nullIfMissing),
  ]);
  if (!t || !access) notFound();
  const [context, applications, activity] = await Promise.all([
    access.update ? formContext(actor) : null,
    tagApplications(actor, { includeInactive: true }),
    can(actor, "tags.view_activity")
      ? listTagActivity(actor, { tagId, page: q.page() }).catch(nullIfMissing)
      : null,
  ]);

  const id = t.id!;
  const version = t.version!;
  const status = t.status!;
  const project = t.project!;
  const ref = (r: { id: string; code: string; name: string }) => ({
    id: r.id,
    label: `${r.code} · ${r.name}`,
  });
  const developers = t.developers?.map((d) => ({
    id: d.userId,
    label: d.name,
  }));
  const ledger = t.commissions;
  const current = inForceId(ledger);
  const number = (entryId: string | null | undefined) =>
    (ledger?.findIndex((c) => c.id === entryId) ?? -1) + 1;

  const LEDGER: Column<Entry>[] = [
    { header: "Entry", cell: (c) => `#${number(c.id)}` },
    { header: "Date", cell: (c) => formatDate(c.entryDate) },
    {
      header: "Type",
      cell: (c) => (
        <span className="block">
          {entryLabel(c.cause!, c.kind!)}{" "}
          {c.id === current && <Badge variant="secondary">In force</Badge>}
          {(c.reversesId || c.replacesId) && (
            <span className="block text-xs text-muted-foreground">
              {c.reversesId
                ? `Reverses #${number(c.reversesId)}`
                : `Replaces #${number(c.replacesId)}`}
            </span>
          )}
        </span>
      ),
    },
    {
      header: "Rate used",
      cell: (c) =>
        `${c.rateIsGlobal ? "Global default" : "Application rate"} from ${formatDate(c.rateFrom)}`,
    },
    {
      header: "Commission",
      right: true,
      cell: (c) => <Amount value={c.commissionAmount} />,
    },
    {
      header: "Shares",
      cell: (c) =>
        c.shares ? (
          <ul>
            {c.shares.map((s) => (
              <li key={s.userId}>
                {s.name ?? "—"}: <Amount value={s.amount} />
              </li>
            ))}
          </ul>
        ) : (
          restricted
        ),
    },
    {
      header: "Reason",
      cell: (c) => (c.reason === undefined ? restricted : (c.reason ?? "—")),
    },
    { header: "Recorded", cell: (c) => formatUtc(c.recordedAt!) },
  ];

  return (
    <div className="space-y-6">
      <Link
        href="/tags"
        className="text-sm text-muted-foreground hover:underline"
      >
        ← Tags
      </Link>
      <PageHeader
        title={`Tag for ${t.applicationLabel}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Link
              href={`/projects/${project.id}?tab=tags`}
              className="hover:underline"
            >
              {ref(project).label}
            </Link>
            <TagStatusBadge status={status} />
          </span>
        }
      >
        <div className="flex flex-wrap gap-2">
          {context && (status === "pending" || context.tasks || context.notes) && (
            <EditTagButton
              context={context}
              tag={{
                id,
                version,
                status,
                statusDate: t.statusDate!,
                requestedOn: t.requestedOn!,
                project: ref(project),
                task: t.task ? ref(t.task) : null,
                application: {
                  id: t.zohoApplicationId!,
                  label: t.applicationLabel!,
                },
                customerEmail: t.customerEmail,
                notes: t.notes,
                developers,
              }}
            />
          )}
          {access.correct && developers && (
            <CorrectCommissionButton
              tagId={id}
              version={version}
              projectId={project.id}
              developers={developers}
            />
          )}
          <StatusActions
            tag={{
              id,
              version,
              status,
              statusDate: t.statusDate!,
              requestedOn: t.requestedOn!,
              applicationId: t.zohoApplicationId!,
            }}
            transitions={access.transitions}
            today={companyToday()}
            showRate={canField(actor, "tags", "commissions", "read")}
          />
        </div>
      </PageHeader>
      {access.readOnlyReason && <Notice>{access.readOnlyReason}</Notice>}

      <dl className="max-w-2xl divide-y">
        <Row
          label="Customer email"
          value={t.customerEmail === undefined ? restricted : t.customerEmail}
        />
        <Row label="Zoho application" value={t.applicationLabel} />
        <Row label="Client" value={t.client ? ref(t.client).label : restricted} />
        {t.task && (
          <Row
            label="Task"
            value={
              <Link
                href={`/tasks/${t.task.id}?tab=tags`}
                className="hover:underline"
              >
                {ref(t.task).label}
              </Link>
            }
          />
        )}
        <Row
          label="Requested"
          value={`${formatDate(t.requestedOn)}${
            t.ageDays != null
              ? ` (waiting ${t.ageDays} ${t.ageDays === 1 ? "day" : "days"})`
              : ""
          }`}
        />
        <Row
          label="Status"
          value={`${TAG_STATUS_LABELS[status]}${
            status === "pending" ? "" : ` on ${formatDate(t.statusDate)}`
          }`}
        />
        <Row
          label="Developers"
          value={
            developers === undefined
              ? restricted
              : developers.map((d) => d.label).join(", ")
          }
        />
        <Row
          label="Commission"
          value={<Commission value={t.commissionAmount} />}
        />
        <Row
          label="Notes"
          value={
            t.notes === undefined ? (
              restricted
            ) : (
              <span className="whitespace-pre-wrap">{t.notes ?? "—"}</span>
            )
          }
        />
      </dl>

      <Section
        id="commissions"
        title="Commission records"
        description="Nothing is overwritten: a correction reverses the earlier record and adds a new one."
      >
        {ledger ? (
          <DataTable
            label="Commission records"
            columns={LEDGER}
            rows={ledger}
            rowKey={(c) => c.id!}
            empty="No commission has been recorded."
          />
        ) : (
          <Notice>You cannot see commission amounts.</Notice>
        )}
      </Section>
      <Section id="status-history" title="Status history">
        <DataTable
          label="Status history"
          columns={HISTORY}
          rows={t.history}
          rowKey={(h) => `${h.changedAt!.toISOString()}-${h.toStatus}`}
          empty="No status recorded."
        />
      </Section>
      {activity && (
        <Section id="activity" title="Activity">
          <TagActivity
            activity={activity}
            applications={new Map(applications.map((a) => [a.value, a.label]))}
            basePath={`/tags/${id}`}
          />
        </Section>
      )}
    </div>
  );
}
