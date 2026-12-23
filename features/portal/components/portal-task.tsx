import Link from "next/link";
import { ArchivedBadge } from "@/features/projects/components/project-badges";
import { MarkdownView } from "@/features/projects/components/markdown";
import { formatDate } from "@/features/projects/lib/format";
import type { PortalTaskPage } from "@/server/modules/portal/query-service";
import { PortalLinkPending } from "./portal-link-pending";
import { ArchivedNotice, Empty, MoreTasks, Section, TaskList } from "./portal-project";
import { Facts, Pager, PortalProgress, PortalStatus, hoursText } from "./portal-project-parts";

export function PortalTaskDetail({ d, companyPath }: { d: PortalTaskPage; companyPath: string }) {
  const { project, path, task: t } = d;
  const projectPath = `${companyPath}/projects/${project.id}`;
  const crumbs = [
    { href: companyPath, name: "All projects" },
    { href: projectPath, name: project.name },
    ...path.map((p) => ({ href: `${projectPath}/tasks/${p.id}`, name: p.name })),
  ];
  const facts: [string, string][] = [
    ["Start", formatDate(t.startDate)],
    ["Due", formatDate(t.dueDate)],
  ];
  if (t.completedDate) facts.push(["Completed on", formatDate(t.completedDate)]);
  if (t.milestone) facts.push(["Milestone", t.milestone]);
  if (t.billableMinutes !== null)
    facts.push([t.progress ? "Billable hours with subtasks" : "Billable hours", hoursText(t.billableMinutes)]);
  return (
    <div className="space-y-8">
      <div className="space-y-4">
        <nav aria-label="Breadcrumb">
          <ol className="flex flex-wrap gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {crumbs.map((c) => (
              <li key={c.href} className="min-w-0 break-words">
                <Link href={c.href} className="underline-offset-4 hover:underline">
                  {c.name}
                </Link>{" "}
                <span aria-hidden>/</span>
              </li>
            ))}
            <li aria-current="page" className="min-w-0 break-words text-foreground">
              {t.name}
            </li>
          </ol>
        </nav>
        <Link
          href={projectPath}
          className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:underline"
        >
          ← Back to project
          <PortalLinkPending />
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight break-words">{t.name}</h1>
        <div className="flex flex-wrap gap-2">
          <PortalStatus status={t.status} />
          {project.archived && <ArchivedBadge />}
        </div>
        {project.archived && <ArchivedNotice />}
        {t.progress && <PortalProgress progress={t.progress} />}
        <Facts facts={facts} className="grid grid-cols-2 gap-4 sm:grid-cols-4" />
      </div>

      {t.clientNotes && (
        <Section id="portal-update" title="Client Update">
          <MarkdownView source={t.clientNotes} />
        </Section>
      )}

      <Section id="portal-subtasks" title="Subtasks">
        {t.subtasks.length === 0 ? (
          <Empty>No subtasks to show.</Empty>
        ) : (
          <TaskList tasks={t.subtasks} projectPath={projectPath} />
        )}
        {d.moreTasks && <MoreTasks />}
        <Pager
          label="Subtask pages"
          page={d.page}
          pages={d.pages}
          href={(n) => `${projectPath}/tasks/${t.id}?page=${n}#portal-subtasks`}
        />
      </Section>
    </div>
  );
}
