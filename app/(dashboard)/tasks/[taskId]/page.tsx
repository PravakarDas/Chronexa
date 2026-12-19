import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/features/access/components/page-header";
import { TaskFinanceTab } from "@/features/finance/components/task-finance-tab";
import { TaskActivity } from "@/features/tasks/components/task-activity";
import { TaskAssignees } from "@/features/tasks/components/task-assignees";
import { TaskComments } from "@/features/tasks/components/task-comments";
import { TaskDependencies } from "@/features/tasks/components/task-dependencies";
import {
  SubtaskList,
  TaskActions,
  type TaskDetailData,
  TaskHeaderBadges,
  TaskOverview,
} from "@/features/tasks/components/task-detail";
import { TaskStatusHistory } from "@/features/tasks/components/task-history";
import { TagsTab } from "@/features/tags/components/tags-tab";
import { taskReadOnlyReason } from "@/features/tasks/lib/read-only";
import { pageParam } from "@/features/tasks/lib/task-tree";
import { TaskTimeTab } from "@/features/timesheets/components/time-tabs";
import { can } from "@/server/core/authz/authorize";
import { isAppError } from "@/server/core/authz/errors";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { canField } from "@/server/core/authz/fields";
import { projectFinanceAccess } from "@/server/modules/finance/options-service";
import { getTaskPrice } from "@/server/modules/finance/pricing-service";
import { taskReport } from "@/server/modules/finance/report-service";
import { tagFormContext } from "@/server/modules/tags/options-service";
import { listTags } from "@/server/modules/tags/tag-service";
import { listTaskActivity } from "@/server/modules/tasks/activity-service";
import { listTaskComments } from "@/server/modules/tasks/comment-service";
import { taskDependencies } from "@/server/modules/tasks/dependency-service";
import { taskStatusHistory } from "@/server/modules/tasks/lifecycle-service";
import { listTaskStatuses } from "@/server/modules/tasks/status-service";
import { getTask } from "@/server/modules/tasks/task-service";
import { listPlannedActivity } from "@/server/modules/timesheets/activity-service";
import { getPlannedHours } from "@/server/modules/timesheets/budget-service";
import { listEntries } from "@/server/modules/timesheets/entry-service";
import { taskTimeSummary } from "@/server/modules/timesheets/report-service";

export const metadata: Metadata = { title: "Task" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TABS = ["overview", "subtasks", "dependencies", "comments", "history", "time", "finance", "tags", "activity"] as const;
type Tab = (typeof TABS)[number];

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const missing = (err: unknown) => isAppError(err) && (err.code === "NOT_FOUND" || err.code === "VALIDATION");

export default async function TaskPage({
  params,
  searchParams,
}: {
  params: Promise<{ taskId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { taskId } = await params;
  const sp = await searchParams;
  const { actor } = await requirePagePermission("tasks.view");
  if (!UUID.test(taskId)) notFound();

  // Missing and out-of-scope tasks (task scope or project scope) are the
  // same NOT_FOUND.
  const t = await getTask(actor, taskId).catch((err) => {
    if (missing(err)) notFound();
    throw err;
  });

  const activityPage = pageParam(first(sp.page));
  const [statuses, deps, comments, history, activity] = await Promise.all([
    t.allowed.changeStatus ? listTaskStatuses(actor) : Promise.resolve([]),
    taskDependencies(actor, t.id),
    listTaskComments(actor, t.id),
    taskStatusHistory(actor, t.id),
    t.allowed.viewActivity
      ? listTaskActivity(actor, { taskId: t.id, page: activityPage }).catch((err) => {
          // view_activity may have a narrower scope than view.
          if (isAppError(err) && err.code === "NOT_FOUND") return null;
          throw err;
        })
      : Promise.resolve(null),
  ]);

  // Time: timesheets.view (Timesheets module enabled), for this visible task.
  const orNull = (err: unknown) => {
    if (isAppError(err) && err.code === "NOT_FOUND") return null;
    throw err;
  };
  const timeOn = can(actor, "timesheets.view");
  const [timeSummary, planned, timeEntries, plannedActivity] = timeOn
    ? await Promise.all([
        taskTimeSummary(actor, { taskId: t.id }).catch(orNull),
        getPlannedHours(actor, { projectId: t.project.id, taskId: t.id }).catch(orNull),
        listEntries(actor, { projectId: t.project.id, taskId: t.id }).catch(orNull),
        can(actor, "timesheets.view_activity")
          ? listPlannedActivity(actor, {
              projectId: t.project.id,
              taskId: t.id,
              page: pageParam(first(sp.ppage)),
            }).catch(orNull)
          : Promise.resolve(null),
      ])
    : [null, null, null, null];

  // Finance: finance.view for this task's project (Finance module enabled).
  const finance = can(actor, "finance.view")
    ? await projectFinanceAccess(actor, t.project.id)
        .then(async (access) => {
          const [price, report] = await Promise.all([
            canField(actor, "finance", "revenue", "read") ? getTaskPrice(actor, { taskId: t.id }) : null,
            can(actor, "finance.view_reports") ? taskReport(actor, { projectId: t.project.id }) : null,
          ]);
          // Only this task's row leaves the server.
          return { access, price, report: report?.tasks.find((r) => r.taskId === t.id) ?? null };
        })
        .catch(orNull)
    : null;

  // Tags linked to this task: tags.view (Tags module enabled).
  const tags = can(actor, "tags.view")
    ? await Promise.all([
        listTags(actor, { projectId: t.project.id, taskId: t.id }),
        tagFormContext(actor, t.project.id),
      ])
    : null;

  const { completedAt, cancelledAt, createdAt, updatedAt, assignees, ...rest } = t;
  const data: TaskDetailData = {
    ...rest,
    completedAt: iso(completedAt),
    cancelledAt: iso(cancelledAt),
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
  const readOnly = taskReadOnlyReason(data);
  const canUnassign = !readOnly && can(actor, "tasks.assign");

  const available: Tab[] = TABS.filter(
    (x) =>
      (x !== "activity" || activity !== null) &&
      (x !== "time" || timeSummary !== null) &&
      (x !== "finance" || finance !== null) &&
      (x !== "tags" || tags !== null),
  );
  const requested = first(sp.tab) as Tab | undefined;
  const tab: Tab = requested && available.includes(requested) ? requested : "overview";

  return (
    <div className="space-y-4">
      <Link href="/tasks" className="text-sm text-muted-foreground hover:underline">
        ← Tasks
      </Link>
      <PageHeader title={t.name} description={<TaskHeaderBadges t={data} />}>
        <TaskActions t={data} statuses={statuses} />
      </PageHeader>
      {readOnly && (
        <p role="status" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {readOnly}
        </p>
      )}
      {t.project.ownerInactive && !readOnly && (
        <p role="alert" className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          This project&apos;s owner is inactive. No task can be created or reopened here until an active owner is chosen.
        </p>
      )}

      <Tabs defaultValue={tab}>
        <TabsList className="flex-wrap">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="subtasks">Subtasks ({t.subtasks.length})</TabsTrigger>
          <TabsTrigger value="dependencies">Dependencies ({deps.blockedBy.length + deps.blocking.length})</TabsTrigger>
          <TabsTrigger value="comments">Comments ({comments.comments.filter((c) => !c.removed).length})</TabsTrigger>
          <TabsTrigger value="history">Status history</TabsTrigger>
          {timeSummary && <TabsTrigger value="time">Time</TabsTrigger>}
          {finance && <TabsTrigger value="finance">Finance</TabsTrigger>}
          {tags && <TabsTrigger value="tags">Tags</TabsTrigger>}
          {activity && <TabsTrigger value="activity">Activity</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview" className="space-y-4 pt-2">
          <TaskOverview t={data} canViewClients={can(actor, "clients.view")} />
          <Card>
            <CardHeader>
              <CardTitle>Assignees</CardTitle>
            </CardHeader>
            <CardContent>
              <TaskAssignees
                taskId={t.id}
                assignees={assignees.map((a) => ({
                  assignmentId: a.assignmentId,
                  userId: a.userId,
                  name: a.name,
                  active: a.active,
                }))}
                canAssign={t.allowed.assign}
                canUnassign={canUnassign}
              />
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="subtasks" className="pt-2">
          <SubtaskList t={data} />
        </TabsContent>
        <TabsContent value="dependencies" className="pt-2">
          <TaskDependencies taskId={t.id} data={deps} />
        </TabsContent>
        <TabsContent value="comments" className="pt-2">
          <TaskComments
            taskId={t.id}
            comments={comments.comments.map((c) => ({
              id: c.id,
              authorName: c.authorName,
              body: c.body,
              createdAt: c.createdAt.toISOString(),
              editedAt: iso(c.editedAt),
              removed: c.removed,
              version: c.version,
              canEdit: c.canEdit,
              canRemove: c.canRemove,
            }))}
            canAdd={comments.canAdd}
            readOnlyReason={readOnly ? "Comments are read-only here." : null}
          />
        </TabsContent>
        <TabsContent value="history" className="pt-2">
          <TaskStatusHistory rows={history.map((h) => ({ ...h, changedAt: h.changedAt.toISOString() }))} />
        </TabsContent>
        {timeSummary && (
          <TabsContent value="time" className="pt-2">
            <TaskTimeTab
              project={{ id: t.project.id, label: `${t.project.code} · ${t.project.name}` }}
              task={{ id: t.id, label: `${t.code} · ${t.name}` }}
              summary={timeSummary}
              planned={planned}
              entries={timeEntries}
              // Completed or cancelled tasks still take late time (a warning); archived projects do not.
              canLog={can(actor, "timesheets.create") && !t.project.archived}
              plannedActivity={plannedActivity}
            />
          </TabsContent>
        )}
        {finance && (
          <TabsContent value="finance" className="pt-2">
            <TaskFinanceTab
              taskId={t.id}
              price={finance.price}
              report={finance.report}
              canEditPrice={finance.access.managePricing}
              readOnlyReason={finance.access.readOnlyReason}
            />
          </TabsContent>
        )}
        {tags && (
          <TabsContent value="tags" className="pt-2">
            <TagsTab
              project={{ id: t.project.id, label: `${t.project.code} · ${t.project.name}` }}
              task={{ id: t.id, label: `${t.code} · ${t.name}` }}
              tags={tags[0]}
              create={tags[1]}
              allTasks
              archived={t.project.archived || t.clientArchived}
            />
          </TabsContent>
        )}
        {activity && (
          <TabsContent value="activity" className="pt-2">
            <TaskActivity
              rows={activity.rows}
              page={activity.page}
              total={activity.total}
              pageSize={activity.pageSize}
              basePath={`/tasks/${t.id}`}
            />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
