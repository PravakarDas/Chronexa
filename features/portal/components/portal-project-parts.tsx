import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Progress as ProgressBar } from "@/components/ui/progress";
import { ArchivedBadge, ProjectStatusBadge } from "@/features/projects/components/project-badges";
import { formatDate } from "@/features/projects/lib/format";
import { formatMinutes } from "@/lib/duration";
import { STATUS_CATEGORY_LABELS } from "@/server/modules/projects/constants";
import type { ProjectStatusCategory } from "@/server/modules/projects/schema";
import type { PortalProjectRow } from "@/server/modules/portal/query-service";
import { type Progress, progressLabel } from "@/server/modules/tasks/progress";
import { PortalLinkPending } from "./portal-link-pending";

const COLORS: Record<ProjectStatusCategory, string> = {
  open: "blue",
  on_hold: "amber",
  completed: "green",
  cancelled: "gray",
};

export function PortalStatus({ status }: { status: ProjectStatusCategory }) {
  return <ProjectStatusBadge label={STATUS_CATEGORY_LABELS[status]} color={COLORS[status]} category={status} />;
}

export function PortalProjectBadges({ p }: { p: PortalProjectRow }) {
  return (
    <span className="flex flex-wrap gap-2">
      <PortalStatus status={p.status} />
      {p.archived && (
        <>
          <ArchivedBadge />
          <Badge variant="outline" className="border-dashed text-muted-foreground">
            Read-only
          </Badge>
        </>
      )}
    </span>
  );
}

export function PortalProgress({ progress }: { progress: Progress }) {
  return (
    <div className="space-y-1">
      {progress.state === "progress" && (
        <ProgressBar value={progress.percent} aria-label={progressLabel(progress)} className="h-1.5" />
      )}
      <p className="text-sm text-muted-foreground">{progressLabel(progress)}</p>
    </div>
  );
}

export const hoursText = (minutes: number) => `${formatMinutes(minutes)} h`;

export function Facts({ facts, className }: { facts: [string, string][]; className?: string }) {
  return (
    <dl className={className}>
      {facts.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="text-sm font-medium break-words tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Dates and total billable hours of a project. */
export function PortalProjectFacts({ p, className }: { p: PortalProjectRow; className?: string }) {
  const facts: [string, string][] = [
    ["Planned start", formatDate(p.startDate)],
    ["Deadline", formatDate(p.deadline)],
    ...(p.completedDate ? [["Completed on", formatDate(p.completedDate)] as [string, string]] : []),
    ...(p.billableMinutes === null ? [] : [["Billable hours", hoursText(p.billableMinutes)] as [string, string]]),
  ];
  return <Facts facts={facts} className={className} />;
}

/** Previous and next page; nothing when everything fits on one page. */
export function Pager({
  label,
  page,
  pages,
  href,
  children,
}: {
  label: string;
  page: number;
  pages: number;
  href: (page: number) => string;
  children?: React.ReactNode;
}) {
  if (pages <= 1) return null;
  return (
    <nav aria-label={label} className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground">
        {children ?? `Page ${page} of ${pages}`}
      </p>
      <div className="flex gap-2">
        {page > 1 && (
          <Button asChild size="sm" variant="outline">
            <Link href={href(page - 1)}>
              Previous
              <PortalLinkPending />
            </Link>
          </Button>
        )}
        {page < pages && (
          <Button asChild size="sm" variant="outline">
            <Link href={href(page + 1)}>
              Next
              <PortalLinkPending />
            </Link>
          </Button>
        )}
      </div>
    </nav>
  );
}
