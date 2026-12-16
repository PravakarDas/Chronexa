import type { Metadata } from "next";
import { PageHeader } from "@/features/access/components/page-header";
import { StatusAdmin } from "@/features/projects/components/status-admin";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listStatusesForAdmin } from "@/server/modules/projects/status-service";

export const metadata: Metadata = { title: "Project statuses" };

export default async function ProjectStatusesPage() {
  const { actor } = await requirePagePermission("projects.manage_statuses");
  const rows = await listStatusesForAdmin(actor);
  return (
    <div className="space-y-4">
      <PageHeader
        title="Project statuses"
        description="The workflow columns of projects. New projects start in the default status."
      />
      <StatusAdmin rows={rows} />
    </div>
  );
}
