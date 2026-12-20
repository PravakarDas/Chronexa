import { Badge } from "@/components/ui/badge";
import { MarkdownView } from "@/features/projects/components/markdown";
import { formatDate } from "@/features/projects/lib/format";
import type { PortalMilestone, PortalProject, PortalTask } from "@/server/modules/portal/query-service";
import { MILESTONE_STATUS_LABELS } from "@/server/modules/tasks/constants";
import { PortalProgress, PortalProjectBadges, PortalProjectFacts, PortalStatus, hoursText } from "./portal-project-parts";

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => (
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

function TaskItem({ t }: { t: PortalTask }) {
  return (
    <li className="p-3">
      {/* Indented up to four levels, so deep tasks stay readable on a phone. */}
      <div
        className="flex flex-wrap items-center justify-between gap-2"
        style={{ paddingInlineStart: `${Math.min(t.depth, 4) * 1.25}rem` }}
      >
        <div className="min-w-0">
          <p className="font-medium break-words">
            {t.depth > 0 && <span className="sr-only">Subtask, level {t.depth}: </span>}
            {t.name}
          </p>
          <p className="text-sm text-muted-foreground">
            {[t.milestone && `Milestone: ${t.milestone}`, dates(t)].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {t.billableMinutes !== null && (
            <span className="text-sm tabular-nums">
              {hoursText(t.billableMinutes)} billable{t.hasSubtasks && " with subtasks"}
            </span>
          )}
          <PortalStatus status={t.status} />
        </div>
      </div>
    </li>
  );
}

export function PortalProjectDetail({ p }: { p: PortalProject }) {
  return (
    <div className="space-y-8">
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight break-words">{p.name}</h1>
        <PortalProjectBadges p={p} />
        {p.archived && (
          <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
            This project is archived. Its information is kept for reference and no longer changes.
          </p>
        )}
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
            <ul className="divide-y rounded-md border">
              {p.tasks.map((t) => (
                <TaskItem key={t.id} t={t} />
              ))}
            </ul>
          )}
          {p.moreTasks && (
            <p className="text-sm text-muted-foreground">
              Only the first {p.tasks.length} tasks are listed. Progress counts all of them.
            </p>
          )}
        </Section>
      )}
    </div>
  );
}
