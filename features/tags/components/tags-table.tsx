import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import {
  Amount,
  type Column,
  DataTable,
  Notice,
} from "@/features/finance/components/figures";
import { formatDate } from "@/features/projects/lib/format";
import { TAG_STATUS_LABELS } from "@/server/modules/tags/constants";
import type { TagStatus } from "@/server/modules/tags/schema";
import type { listTags } from "@/server/modules/tags/tag-service";

export type TagRow = Awaited<ReturnType<typeof listTags>>["rows"][number];

/** A value the server removed because the viewer may not read it. */
export const restricted = (
  <span className="text-muted-foreground">Restricted</span>
);

export function TagStatusBadge({ status }: { status: TagStatus }) {
  return (
    <Badge
      variant={
        status === "tagged"
          ? "default"
          : status === "pending"
            ? "secondary"
            : "outline"
      }
    >
      {TAG_STATUS_LABELS[status]}
    </Badge>
  );
}

/** The commission in force; no amount is not the same as zero. */
export function Commission({ value }: { value: string | null | undefined }) {
  return value === null ? (
    <span className="text-muted-foreground">None</span>
  ) : (
    <Amount value={value} />
  );
}

/** Tags linked to a task need access to that task. */
export function TaskAccessNotice({ allTasks }: { allTasks: boolean }) {
  return allTasks ? null : (
    <Notice>
      A tag linked to a task is listed only while you can see that task. With
      the Tasks module disabled, such tags are hidden from everyone.
    </Notice>
  );
}

export function TagsTable({
  rows,
  showProject = true,
  empty,
}: {
  rows: readonly TagRow[];
  showProject?: boolean;
  empty: string;
}) {
  const columns: Column<TagRow>[] = [
    {
      header: "Requested",
      cell: (r) => (
        <Link
          href={`/tags/${r.id}`}
          className="font-medium whitespace-nowrap hover:underline"
        >
          {formatDate(r.requestedOn)}
        </Link>
      ),
    },
    {
      header: "Customer",
      cell: (r) =>
        r.customerEmail === undefined ? restricted : r.customerEmail,
    },
    { header: "Application", cell: (r) => r.applicationLabel },
    ...(showProject
      ? [
          {
            header: "Project",
            cell: (r: TagRow) => `${r.project!.code} · ${r.project!.name}`,
          },
        ]
      : []),
    { header: "Task", cell: (r) => (r.task ? r.task.name : "—") },
    {
      header: "Status",
      cell: (r) => (
        <span className="block">
          <TagStatusBadge status={r.status!} />
          <span className="block text-xs text-muted-foreground">
            {r.status === "pending"
              ? `Waiting ${r.ageDays} ${r.ageDays === 1 ? "day" : "days"}`
              : formatDate(r.statusDate)}
          </span>
        </span>
      ),
    },
    {
      header: "Developers",
      cell: (r) =>
        r.developers === undefined
          ? restricted
          : r.developers.map((d) => d.name).join(", ") || "—",
    },
    {
      header: "Commission",
      right: true,
      cell: (r) => <Commission value={r.commissionAmount} />,
    },
  ];
  return (
    <DataTable
      label="Tags"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id!}
      empty={empty}
    />
  );
}
