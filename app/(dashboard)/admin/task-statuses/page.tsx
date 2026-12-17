import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { TaskStatusAdmin } from "@/features/tasks/components/task-status-admin";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listTaskStatusesForAdmin } from "@/server/modules/tasks/status-service";

export const metadata: Metadata = { title: "Task statuses" };

export default async function TaskStatusesPage() {
  const { actor } = await requirePagePermission("tasks.manage_statuses");
  const rows = await listTaskStatusesForAdmin(actor);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Task statuses"
        description="The workflow columns of tasks. New tasks start in the default status."
      />
      <TaskStatusAdmin rows={rows} />
    </div>
  );
}
