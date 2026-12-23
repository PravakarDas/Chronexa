import { ArrowRight, ChevronRight, Circle, CircleCheck, CirclePause, CircleX } from "lucide-react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { MarkdownView } from "@/features/projects/components/markdown";
import { formatDate } from "@/features/projects/lib/format";
import { cn } from "@/lib/utils";
import type { PortalMilestone, PortalProject, PortalTask } from "@/server/modules/portal/query-service";
import { MILESTONE_STATUS_LABELS } from "@/server/modules/tasks/constants";
import { PortalLinkPending } from "./portal-link-pending";
import {
  Pager,
  PortalProgress,
  PortalProjectBadges,
  PortalProjectFacts,
  PortalStatus,
  hoursText,
} from "./portal-project-parts";

export function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

export const Empty = ({ children }: { children: React.ReactNode }) => (
  <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">{children}</p>
);

function dates(r: { startDate?: string | null; dueDate: string | null; completedDate: string | null }) {
  return [
    r.startDate && `Starts ${formatDate(r.startDate)}`,
    r.dueDate && `Due ${formatDate(r.dueDate)}`,
    r.completedDate && `Completed ${formatDate(r.completedDate)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function MilestoneItem({ m }: { m: PortalMilestone }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="min-w-0">
        <p className="font-medium break-words">{m.name}</p>
        <p className="text-sm text-muted-foreground">{dates(m)}</p>
      </div>
      <Badge variant={m.status === "completed" ? "secondary" : "outline"}>{MILESTONE_STATUS_LABELS[m.status]}</Badge>
    </li>
  );
}

// Decoration only: the status badge says the same in words.
const STATUS_ICONS = { open: Circle, on_hold: CirclePause, completed: CircleCheck, cancelled: CircleX };

function TaskItem({ t, projectPath, depth = 0 }: { t: PortalTask; projectPath: string; depth?: number }) {
  const Icon = STATUS_ICONS[t.status];
  const details = [t.milestone && `Milestone: ${t.milestone}`, dates(t)].filter(Boolean).join(" · ");
  return (
    <li className={cn("space-y-2 py-3", depth === 0 && "px-3", depth > 0 && depth <= 4 && "pl-3")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 gap-2">
          <Icon
            aria-hidden
            className={cn("mt-1 size-4 shrink-0 text-muted-foreground", t.status === "completed" && "text-green-600")}
          />
          <div className="min-w-0">
            <p className="font-medium break-words">
              {/* No prefetch: a project can list very many tasks. */}
              <Link
                href={`${projectPath}/tasks/${t.id}`}
                prefetch={false}
                className="underline-offset-4 hover:underline"
              >
                {t.name}
                <ArrowRight aria-hidden className="mx-1 inline size-4 text-muted-foreground" />
                <PortalLinkPending />
              </Link>
            </p>
            {details && <p className="text-sm text-muted-foreground">{details}</p>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {t.billableMinutes !== null && (
            <span className="text-sm tabular-nums">
              {hoursText(t.billableMinutes)} billable{t.progress && " with subtasks"}
            </span>
          )}
          <PortalStatus status={t.status} />
        </div>
      </div>
      {t.progress && <PortalProgress progress={t.progress} />}
      {t.clientNotes && (
        <div className="rounded-md bg-muted/50 p-3">
          <p className="text-xs font-medium text-muted-foreground">Client Update</p>
          {/* Shortened; the task page has all of it. Opens when a link inside gets the focus. */}
          <MarkdownView source={t.clientNotes} className="line-clamp-3 focus-within:line-clamp-none" />
        </div>
      )}
      {t.subtasks.length > 0 && (
        <Collapsible>
          <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm py-1 text-sm font-medium underline-offset-4 hover:underline">
            <ChevronRight aria-hidden className="size-4 transition-transform group-data-[state=open]:rotate-90" />
            Subtasks<span className="sr-only"> of {t.name}</span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            {/* Indented up to four levels, so deep tasks stay readable on a phone. */}
            <ul className={cn("divide-y", depth < 4 && "ml-2 border-l")}>
              {t.subtasks.map((s) => (
                <TaskItem key={s.id} t={s} projectPath={projectPath} depth={depth + 1} />
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      )}
    </li>
  );
}

export function TaskList({ tasks, projectPath }: { tasks: PortalTask[]; projectPath: string }) {
  return (
    <ul className="divide-y rounded-md border">
      {tasks.map((t) => (
        <TaskItem key={t.id} t={t} projectPath={projectPath} />
      ))}
    </ul>
  );
}

export const ArchivedNotice = () => (
  <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
    This project is archived. Its information is kept for reference and no longer changes.
  </p>
);

export const MoreTasks = () => (
  <p className="text-sm text-muted-foreground">
    Not every subtask fits on this page: open a task to see all of its subtasks. Progress and hours count all of them.
  </p>
);

export function PortalProjectDetail({ p, companyPath }: { p: PortalProject; companyPath: string }) {
  return (
    <div className="space-y-8">
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight break-words">{p.name}</h1>
        <PortalProjectBadges p={p} />
        {p.archived && <ArchivedNotice />}
        {p.progress && <PortalProgress progress={p.progress} />}
        <PortalProjectFacts p={p} className="grid grid-cols-2 gap-4 sm:grid-cols-4" />
      </div>

      {p.clientNotes && (
        <Section id="portal-notes" title="Notes">
          <MarkdownView source={p.clientNotes} />
        </Section>
      )}

      {p.milestones && (
        <Section id="portal-milestones" title="Milestones">
          {p.milestones.length === 0 ? (
            <Empty>No milestones to show.</Empty>
          ) : (
            <ul className="divide-y rounded-md border">
              {p.milestones.map((m) => (
                <MilestoneItem key={m.id} m={m} />
              ))}
            </ul>
          )}
        </Section>
      )}

      {p.tasks && (
        <Section id="portal-tasks" title="Tasks">
          {p.tasks.length === 0 ? (
            <Empty>No tasks to show.</Empty>
          ) : (
            <TaskList tasks={p.tasks} projectPath={`${companyPath}/projects/${p.id}`} />
          )}
          {p.moreTasks && <MoreTasks />}
          <Pager
            label="Task pages"
            page={p.taskPage}
            pages={p.taskPages}
            href={(n) => `${companyPath}/projects/${p.id}?page=${n}#portal-tasks`}
          />
        </Section>
      )}
    </div>
  );
}
