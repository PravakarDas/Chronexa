import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/features/access/components/page-header";
import { ProjectFinanceTab } from "@/features/finance/components/project-finance-tab";
import { labelIds } from "@/features/finance/components/transactions-table";
import { ProjectActivity } from "@/features/projects/components/project-activity";
import {
  InactiveOwnerNotice,
  type ProjectDetailData,
  ProjectHeaderBadges,
  ProjectOverview,
  ProjectTaskSummary,
  ReadOnlyNotice,
} from "@/features/projects/components/project-detail";
import { ProjectLifecycleActions } from "@/features/projects/components/project-lifecycle";
import { ProjectLinks } from "@/features/projects/components/project-links";
import { ProjectNotes } from "@/features/projects/components/project-notes";
import { ProjectPricing } from "@/features/projects/components/project-pricing";
import { ProjectTeam } from "@/features/projects/components/project-team";
import { MilestoneList } from "@/features/tasks/components/milestone-list";
import { ProjectTasks } from "@/features/tasks/components/project-tasks";
import { TagsTab } from "@/features/tags/components/tags-tab";
import { ProjectTimeTab } from "@/features/timesheets/components/time-tabs";
import { companyToday } from "@/lib/company-time";
import { can, grantOf } from "@/server/core/authz/authorize";
import { isAppError } from "@/server/core/authz/errors";
import { canField } from "@/server/core/authz/fields";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listFinanceActivity } from "@/server/modules/finance/activity-service";
import { listTransactions } from "@/server/modules/finance/ledger-service";
import { financeLabels, projectFinanceAccess } from "@/server/modules/finance/options-service";
import { listRatePeriods } from "@/server/modules/finance/pricing-service";
import { projectReport } from "@/server/modules/finance/report-service";
import { projectFinanceSummary } from "@/server/modules/finance/valuation-service";
import { listProjectActivity } from "@/server/modules/projects/activity-service";
import { assignableEmployees } from "@/server/modules/projects/assignment-service";
import type { DuplicateCopyOption } from "@/server/modules/projects/constants";
import { getProject, projectFormOptions, statusOptions } from "@/server/modules/projects/project-service";
import { tagFormContext } from "@/server/modules/tags/options-service";
import { listTags } from "@/server/modules/tags/tag-service";
import { listProjectMilestones } from "@/server/modules/tasks/milestone-service";
import { projectTaskOverview } from "@/server/modules/tasks/report-service";
import { projectTasks } from "@/server/modules/tasks/task-service";
import { listBillingDefaultActivity, listPlannedActivity } from "@/server/modules/timesheets/activity-service";
import { getBillingDefault, getPlannedHours } from "@/server/modules/timesheets/budget-service";
import { listEntries } from "@/server/modules/timesheets/entry-service";
import { projectTimeSummary } from "@/server/modules/timesheets/report-service";

export const metadata: Metadata = { title: "Project" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// No placeholder tabs: Attachments adds its own when it exists.
// Tasks and Milestones need tasks.view (Tasks module enabled); Time needs
// timesheets.view (Timesheets module enabled; works without Tasks); Finance
// needs finance.view for this project (Finance module enabled); Tags needs
// tags.view (Tags module enabled).
const TABS = ["overview", "team", "tasks", "milestones", "time", "notes", "links", "pricing", "finance", "tags", "activity"] as const;
type Tab = (typeof TABS)[number];

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export default async function ProjectPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { projectId } = await params;
  const sp = await searchParams;
  const { actor } = await requirePagePermission("projects.view");
  if (!UUID.test(projectId)) notFound();

  // Out-of-scope projects are NOT_FOUND, exactly like missing ones.
  const p = await getProject(actor, projectId).catch((err) => {
    if (isAppError(err) && (err.code === "NOT_FOUND" || err.code === "VALIDATION")) notFound();
    throw err;
  });

  const activityPage = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const activity = p.allowed.viewActivity
    ? await listProjectActivity(actor, { projectId: p.id, page: activityPage }).catch((err) => {
        // view_activity may have a narrower scope than view.
        if (isAppError(err) && err.code === "NOT_FOUND") return null;
        throw err;
      })
    : null;
  const needsFormOptions = p.allowed.update || p.allowed.duplicate;
  const formOptions = needsFormOptions ? await projectFormOptions(actor) : null;
  const employees = p.allowed.manageAssignments ? await assignableEmployees(actor) : null;
  const statuses = p.allowed.changeStatus ? await statusOptions() : [];
  // Milestones: tasks.view inside this (visible) project; absent otherwise.
  const tasksOn = can(actor, "tasks.view");
  const orNull = (err: unknown) => {
    if (isAppError(err) && err.code === "NOT_FOUND") return null;
    throw err;
  };
  const [milestones, tasks, taskSummary] = tasksOn
    ? await Promise.all([
        listProjectMilestones(actor, p.id).catch(orNull),
        projectTasks(actor, p.id).catch(orNull),
        projectTaskOverview(actor, p.id).catch(orNull),
      ])
    : [null, null, null];

  // Time: timesheets.view inside this (visible) project. Planned-hour and
  // billing-default history need view_activity, the latter also billing Read;
  // their pagers use their own query keys (ppage, bpage).
  const timeOn = can(actor, "timesheets.view");
  const pageOf = (v: string | undefined) => Math.min(10_000, Math.max(1, Number.parseInt(v ?? "1", 10) || 1));
  const timeActivityOn = timeOn && can(actor, "timesheets.view_activity");
  const [timeSummary, planned, billingDefault, timeEntries, plannedActivity, billingActivity] = timeOn
    ? await Promise.all([
        projectTimeSummary(actor, { projectId: p.id }).catch(orNull),
        getPlannedHours(actor, { projectId: p.id }).catch(orNull),
        getBillingDefault(actor, p.id).catch(orNull),
        listEntries(actor, { projectId: p.id }).catch(orNull),
        timeActivityOn
          ? listPlannedActivity(actor, { projectId: p.id, page: pageOf(first(sp.ppage)) }).catch(orNull)
          : Promise.resolve(null),
        timeActivityOn && canField(actor, "timesheets", "billing", "read")
          ? listBillingDefaultActivity(actor, { projectId: p.id, page: pageOf(first(sp.bpage)) }).catch(orNull)
          : Promise.resolve(null),
      ])
    : [null, null, null, null, null, null];
  const timeReadOnly = p.archivedAt
    ? "This project is archived: its time is read-only."
    : p.clientArchived
      ? "This project's client is archived: its time is read-only."
      : null;

  // Finance: finance.view may have a narrower scope than projects.view
  // (not found = no tab). With reports access one project report row has
  // every figure of the summary plus costs and profit.
  const finance = can(actor, "finance.view")
    ? await projectFinanceAccess(actor, p.id)
        .then(async (access) => {
          const [report, rates, transactions, financeActivity] = await Promise.all([
            can(actor, "finance.view_reports")
              ? projectReport(actor, { projectId: p.id }).then((r) => r.rows[0] ?? null)
              : projectFinanceSummary(actor, { projectId: p.id }),
            listRatePeriods(actor, { projectId: p.id }),
            listTransactions(actor, { projectId: p.id }),
            can(actor, "finance.view_activity")
              ? listFinanceActivity(actor, { projectId: p.id, page: pageOf(first(sp.fpage)) }).catch(orNull)
              : Promise.resolve(null),
          ]);
          return (
            report && {
              access,
              figures: report,
              rates,
              transactions,
              activity: financeActivity,
              labels: await financeLabels(actor, labelIds(transactions.rows)),
            }
          );
        })
        .catch(orNull)
    : null;

  // Tags: tags.view inside this (visible) project (Tags module enabled).
  const tags = can(actor, "tags.view")
    ? await Promise.all([listTags(actor, { projectId: p.id }), tagFormContext(actor, p.id)])
    : null;

  // Serialized props. Notes, pricing, links and assignments go only to
  // their own tabs; masked values are already absent from `p`.
  const {
    clientNotes,
    internalNotes,
    pricing,
    links,
    assignments,
    completedAt,
    cancelledAt,
    archivedAt,
    createdAt,
    updatedAt,
    ...rest
  } = p;
  const data: ProjectDetailData = {
    ...rest,
    completedAt: iso(completedAt),
    cancelledAt: iso(cancelledAt),
    archivedAt: iso(archivedAt),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };

  const copyable: DuplicateCopyOption[] = [
    "description",
    "clientNotes",
    ...(p.fields.notesRead && p.fields.notesEdit ? (["internalNotes"] as const) : []),
    ...(can(actor, "projects.manage_links") ? (["links"] as const) : []),
    ...(p.fields.pricingRead && p.fields.pricingEdit ? (["pricing"] as const) : []),
    ...(can(actor, "projects.manage_assignments") ? (["assignments"] as const) : []),
    "zohoApplications",
  ];

  const available: Tab[] = TABS.filter(
    (t) =>
      (t !== "pricing" || p.fields.pricingRead) &&
      (t !== "activity" || activity !== null) &&
      (t !== "milestones" || milestones !== null) &&
      (t !== "tasks" || tasks !== null) &&
      (t !== "time" || timeSummary !== null) &&
      (t !== "finance" || finance !== null) &&
      (t !== "tags" || tags !== null),
  );
  const requested = first(sp.tab) as Tab | undefined;
  const tab: Tab = requested && available.includes(requested) ? requested : "overview";
  const currentTeam = assignments.filter((a) => !a.removedAt).length;

  return (
    <div className="space-y-4">
      <Link href="/projects" className="text-sm text-muted-foreground hover:underline">
        ← Projects
      </Link>
      <PageHeader title={p.name} description={<ProjectHeaderBadges p={data} />}>
        <ProjectLifecycleActions
          p={data}
          statuses={statuses}
          duplicate={
            p.allowed.duplicate && formOptions
              ? {
                  source: { id: p.id, name: p.name, clientId: p.client?.id ?? null },
                  clients: formOptions.clients,
                  copyable,
                }
              : null
          }
        />
      </PageHeader>
      <ReadOnlyNotice p={data} />
      <InactiveOwnerNotice p={data} />

      <Tabs defaultValue={tab}>
        <TabsList className="flex-wrap">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="team">Team ({currentTeam})</TabsTrigger>
          {tasks && <TabsTrigger value="tasks">Tasks ({tasks.rows.length}{tasks.truncated ? "+" : ""})</TabsTrigger>}
          {milestones && <TabsTrigger value="milestones">Milestones ({milestones.rows.length})</TabsTrigger>}
          {timeSummary && <TabsTrigger value="time">Time</TabsTrigger>}
          <TabsTrigger value="notes">Notes</TabsTrigger>
          <TabsTrigger value="links">Links ({links.length})</TabsTrigger>
          {p.fields.pricingRead && <TabsTrigger value="pricing">Pricing</TabsTrigger>}
          {finance && <TabsTrigger value="finance">Finance</TabsTrigger>}
          {tags && <TabsTrigger value="tags">Tags</TabsTrigger>}
          {activity && <TabsTrigger value="activity">Activity</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview" className="space-y-4 pt-2">
          {taskSummary && <ProjectTaskSummary s={taskSummary} projectId={p.id} />}
          <ProjectOverview p={data} options={p.allowed.update ? formOptions : null} />
        </TabsContent>
        {tasks && (
          <TabsContent value="tasks" className="pt-2">
            <ProjectTasks
              projectId={p.id}
              rows={tasks.rows}
              truncated={tasks.truncated}
              canCreate={tasks.canCreate && data.owner.active}
              progress={taskSummary?.progress ?? { state: "empty" }}
              readOnlyReason={milestones?.readOnlyReason ?? null}
            />
          </TabsContent>
        )}
        <TabsContent value="team" className="pt-2">
          <ProjectTeam
            projectId={p.id}
            ownerUserId={p.owner.userId}
            ownerName={`${p.owner.name}${p.owner.active ? "" : " (inactive)"}`}
            assignments={assignments.map((a) => ({
              ...a,
              assignedAt: a.assignedAt.toISOString(),
              removedAt: iso(a.removedAt),
            }))}
            canManage={p.allowed.manageAssignments}
            employees={employees}
          />
        </TabsContent>
        {milestones && (
          <TabsContent value="milestones" className="pt-2">
            <MilestoneList
              projectId={p.id}
              rows={milestones.rows.map((m) => ({
                id: m.id,
                name: m.name,
                description: m.description,
                dueDate: m.dueDate,
                status: m.status,
                visibility: m.visibility,
                version: m.version,
                overdue: m.overdue,
                progress: m.progress,
                ...(m.openTasks !== undefined ? { openTasks: m.openTasks } : {}),
              }))}
              canManage={milestones.allowed.manage}
              canManageVisibility={milestones.allowed.manageVisibility}
              readOnlyReason={milestones.readOnlyReason}
              canViewActivity={can(actor, "tasks.view_activity")}
            />
          </TabsContent>
        )}
        {timeSummary && (
          <TabsContent value="time" className="pt-2">
            <ProjectTimeTab
              project={{ id: p.id, label: `${p.code} · ${p.name}` }}
              summary={timeSummary}
              planned={planned}
              billing={billingDefault}
              entries={timeEntries}
              canLog={can(actor, "timesheets.create") && timeReadOnly === null}
              readOnlyReason={timeReadOnly}
              plannedActivity={plannedActivity}
              billingActivity={billingActivity}
            />
          </TabsContent>
        )}
        <TabsContent value="notes" className="pt-2">
          <ProjectNotes
            projectId={p.id}
            version={p.version}
            clientNotes={clientNotes}
            internalNotes={internalNotes}
            canUpdate={p.allowed.update}
            notesRead={p.fields.notesRead}
            notesEdit={p.fields.notesEdit}
          />
        </TabsContent>
        <TabsContent value="links" className="pt-2">
          <ProjectLinks
            projectId={p.id}
            links={links.map((l) => ({ ...l, createdAt: l.createdAt.toISOString() }))}
            canManage={p.allowed.manageLinks}
          />
        </TabsContent>
        {p.fields.pricingRead && (
          <TabsContent value="pricing" className="pt-2">
            <ProjectPricing projectId={p.id} pricing={pricing ?? null} canEdit={p.allowed.editPricing} />
          </TabsContent>
        )}
        {finance && (
          <TabsContent value="finance" className="pt-2">
            <ProjectFinanceTab
              {...finance}
              project={{ id: p.id, label: `${p.code} · ${p.name}` }}
              pricing={p.fields.pricingRead ? (pricing ?? null) : undefined}
              today={companyToday()}
            />
          </TabsContent>
        )}
        {tags && (
          <TabsContent value="tags" className="pt-2">
            <TagsTab
              project={{ id: p.id, label: `${p.code} · ${p.name}` }}
              tags={tags[0]}
              create={tags[1]}
              allTasks={grantOf(actor, "tasks.view")?.scope === "all"}
              archived={!!p.archivedAt || p.clientArchived}
            />
          </TabsContent>
        )}
        {activity && (
          <TabsContent value="activity" className="pt-2">
            <ProjectActivity
              rows={activity.rows}
              page={activity.page}
              total={activity.total}
              pageSize={activity.pageSize}
              basePath={`/projects/${p.id}`}
            />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
