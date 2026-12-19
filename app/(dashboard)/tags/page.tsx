import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Notice,
  Pager,
  Problem,
} from "@/features/finance/components/figures";
import type { Filter } from "@/features/finance/components/filters";
import { href } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  attempt,
  readParams,
} from "@/features/finance/lib/params";
import { TagFilters } from "@/features/tags/components/tag-filters";
import { NewTagButton } from "@/features/tags/components/tag-forms";
import { TagsNav } from "@/features/tags/components/tags-nav";
import {
  TagsTable,
  TaskAccessNotice,
} from "@/features/tags/components/tags-table";
import { requireTagSection } from "@/features/tags/lib/section";
import { can, grantOf } from "@/server/core/authz/authorize";
import { canField } from "@/server/core/authz/fields";
import { TAG_STATUS_LABELS } from "@/server/modules/tags/constants";
import {
  tagApplications,
  tagFilterLabels,
  tagFormContext,
} from "@/server/modules/tags/options-service";
import { tagStatus } from "@/server/modules/tags/schema";
import { listTags } from "@/server/modules/tags/tag-service";

export const metadata: Metadata = { title: "Tags" };

export default async function TagsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireTagSection("tags");
  const reads = (group: string) => canField(actor, "tags", group, "read");
  const clientsOn = can(actor, "clients.view");
  // A record the viewer cannot see has no name here and is not applied.
  const { project, client, task, developer } = await tagFilterLabels(actor, {
    projectId: q.id("project"),
    clientId: clientsOn ? q.id("client") : undefined,
    taskId: q.id("task"),
    developerUserId: q.id("developer"),
  });
  const filters = {
    customer: reads("customer") ? q.text("customer") : undefined,
    status: q.oneOf("status", tagStatus.enumValues),
    application: q.id("application"),
    project: project?.id,
    client: client?.id,
    task: task?.id,
    developer: developer?.id,
    from: q.date("from"),
    to: q.date("to"),
    sort: q.oneOf("sort", ["oldest"]),
  };
  const page = q.page();
  const [list, applications, create] = await Promise.all([
    attempt(() =>
      listTags(actor, {
        customer: filters.customer,
        status: filters.status,
        zohoApplicationId: filters.application,
        projectId: filters.project,
        clientId: filters.client,
        taskId: filters.task,
        developerUserId: filters.developer,
        from: filters.from,
        to: filters.to,
        sort: filters.sort,
        page,
      }),
    ),
    tagApplications(actor, { includeInactive: true }),
    tagFormContext(actor),
  ]);
  const link = (p: number) => href("/tags", { ...filters, page: p });
  const fields: Filter[] = [
    ...(reads("customer")
      ? ([
          {
            type: "search",
            name: "customer",
            label: "Customer email contains",
            value: filters.customer ?? "",
          },
        ] satisfies Filter[])
      : []),
    {
      type: "choice",
      name: "status",
      label: "Status",
      value: filters.status ?? "",
      all: "Any status",
      options: tagStatus.enumValues.map((s) => ({
        value: s,
        label: TAG_STATUS_LABELS[s],
      })),
    },
    {
      type: "options",
      name: "application",
      label: "Zoho application",
      value: filters.application ?? "",
      options: applications,
    },
    { type: "project", name: "project", label: "Project", value: project },
    ...(clientsOn
      ? ([
          { type: "client", name: "client", label: "Client", value: client },
        ] satisfies Filter[])
      : []),
    ...(reads("developers")
      ? ([
          {
            type: "developer",
            name: "developer",
            label: "Developer",
            value: developer,
          },
        ] satisfies Filter[])
      : []),
    {
      type: "date",
      name: "from",
      label: "Requested from",
      value: filters.from ?? "",
    },
    {
      type: "date",
      name: "to",
      label: "Requested to",
      value: filters.to ?? "",
    },
    {
      type: "choice",
      name: "sort",
      label: "Sort by request date",
      value: filters.sort ?? "",
      all: "Newest first",
      options: [{ value: "oldest", label: "Oldest first" }],
    },
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Tags"
        description="Customers tagged for a Zoho application, and the commissions they earn."
      >
        {create && <NewTagButton context={create} />}
      </PageHeader>
      <TagsNav current="tags" sections={sections} />
      <TaskAccessNotice
        allTasks={grantOf(actor, "tasks.view")?.scope === "all"}
      />
      <TagFilters filters={fields} />
      {task && <Notice>Only tags of the task {task.label}.</Notice>}
      {list.ok ? (
        <>
          <TagsTable rows={list.data.rows} empty="No tags match." />
          <Pager
            previous={page > 1 ? link(page - 1) : null}
            next={list.data.hasMore ? link(page + 1) : null}
          />
        </>
      ) : (
        <Problem message={list.message} />
      )}
    </div>
  );
}
